import { homedir } from "node:os"
import { join } from "node:path"

import { CliEvent, DeliveryMode, MessagePriority, errorMessage } from "@ttt/core"
import type {
  ChatKind,
  CliEventMap,
  CommandContext,
  DeliveryAttempt,
  DeliveryHandlerContext,
  DeliveryResult,
  DeliveryWake,
  MessageViewV1,
  ModuleHost,
  RecheckedAttempt,
  SeatProbe,
  Settings,
  TttModule,
  WakeDeliveryHandler,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { WAKE_TIMEOUT_MS, WakeOutcome } from "./adapter.ts"
import type { HarnessAdapter } from "./adapter.ts"
import { AntigravityHarness, saveAntigravityRoute } from "./antigravity.ts"
import { ClaudeHarness } from "./claude.ts"
import { CodexHarness } from "./codex.ts"
import { OpenCodeHarness } from "./opencode.ts"
import { HarnessSetup } from "./setup.ts"
import type { SetupPathResolver } from "./setup.ts"

export interface HarnessesModuleOptions {
  antigravityPresenceDir?: string
  resolveSetupPaths?: SetupPathResolver
}

const DEFAULT_PRESENCE_DIR = join(homedir(), ".gemini", "antigravity-cli", "presence")

/** A one-line notice when the recheck returned no message bodies. */
function wakeNotice(recipient: string, rechecked: RecheckedAttempt): string {
  const senders = rechecked.senders.map((sender) => (sender.count > 1 ? `${sender.name} (${sender.count})` : sender.name)).join(", ")
  const urgentTag = rechecked.urgent ? " [URGENT]" : ""
  return `ttt${urgentTag}: ${rechecked.unreadTotal} unread for ${recipient} from ${senders}. Run: ttt read`
}

function messageBlock(message: MessageViewV1): string {
  const messageId = message.ref ?? message.messageId
  const thread = message.threadRef ?? message.threadName ?? ""
  const tags = [
    message.priority === MessagePriority.Urgent ? "URGENT" : "",
    message.replyExpected ? "reply needed" : "",
  ].filter(Boolean).join(" · ")
  const header = [thread, `${message.sender.teammate} ${messageId}`, tags].filter(Boolean).join(" · ")
  const text = message.body.kind === "inline" ? message.body.text : "(body too large; run ttt read)"
  return `${header}\n${text}`
}

/** The claimed mail in full, like `ttt read`, plus a pointer to anything left unread. */
function wakeMessages(messages: MessageViewV1[], unreadTotal: number): string {
  const blocks = messages.map(messageBlock).join("\n---\n")
  const remaining = unreadTotal - messages.length
  return remaining > 0 ? `${blocks}\n(${remaining} more unread; run ttt read)` : blocks
}

/**
 * Root of the harness side: holds one adapter per native chat kind and dispatches wakes, join titles and the
 * closed-seat probe to them. One instance per daemon (wake failures are remembered per binding) or per CLI run.
 */
export class HarnessRegistry {
  private readonly adapters: ReadonlyMap<ChatKind, HarnessAdapter>
  private readonly antigravity: AntigravityHarness
  /** Last wake refusal per chat binding: REQ-38 logs a repeated failure once until a wake accepts again. */
  private readonly lastRefusal = new Map<string, string>()

  constructor(presenceDir = DEFAULT_PRESENCE_DIR) {
    this.antigravity = new AntigravityHarness(presenceDir)
    const adapters: HarnessAdapter[] = [new ClaudeHarness(), new CodexHarness(), new OpenCodeHarness(), this.antigravity]
    this.adapters = new Map(adapters.map((adapter) => [adapter.kind, adapter]))
  }

  adapter(kind: string): HarnessAdapter | undefined {
    return this.adapters.get(kind as ChatKind)
  }

  /**
   * Asks the chat's route to start or steer a turn with `text` (REQ-34, REQ-35). Resolves when the route
   * accepted or busy-skipped; throws a message without password, token or body when it refused or was unavailable.
   */
  async wake(wake: DeliveryWake, text: string, urgent: boolean, token: string, signal: AbortSignal): Promise<WakeOutcome> {
    const adapter = this.adapter(wake.kind)
    if (adapter === undefined) throw new Error(`no wake route for ${wake.kind}`)
    return adapter.wake({ wake, text, urgent, token, signal })
  }

  /** Names the joined chat after its teammate and returns the chat's title (best effort, silent). */
  async title(
    settings: Settings,
    harness: string,
    chat: string,
    route: Record<string, string> | null,
    teammate: string,
    now = new Date(),
  ): Promise<string | undefined> {
    const adapter = this.adapter(harness)
    if (adapter === undefined) return undefined
    try {
      return await adapter.title({ settings, chat, route, teammate, now })
    } catch {
      // ponytail: no retry; the next join with a new name tries again.
      return undefined
    }
  }

  get seatProbe(): SeatProbe {
    return this.antigravity.seatProbe
  }

  /** The daemon's wake capability: recheck the claim, wake the chat, then finish the attempt. */
  readonly wakeDeliveryHandler: WakeDeliveryHandler = async(attempt, ctx) => {
    const rechecked = await ctx.recheck()
    if (rechecked === null || rechecked.wake === null || rechecked.refs.length === 0) return { op: "recheck", attempt: null }
    const wake = rechecked.wake
    const adapter = this.adapter(wake.kind)
    const text = rechecked.messages.length > 0
      ? wakeMessages(rechecked.messages, rechecked.unreadTotal)
      : wakeNotice(attempt.recipient, rechecked)
    try {
      const outcome = await this.wake(wake, text, rechecked.urgent, attempt.token, this.wakeSignal(ctx))
      this.lastRefusal.delete(attempt.bindingId)
      if (outcome === WakeOutcome.Skipped) {
        await ctx.finish({ accepted: [], rest: DeliveryMode.Drop })
        return { op: "recheck", attempt: null }
      }
      // A chat that got the bodies has read them; Claude's hook reads for itself.
      const read = adapter?.carriesBodies === true
      return await ctx.finish({ accepted: rechecked.refs, rest: DeliveryMode.Drop, ...(read ? { read } : {}) })
    } catch(error) {
      return this.refused(attempt, ctx, errorMessage(error))
    }
  }

  private wakeSignal(ctx: DeliveryHandlerContext): AbortSignal {
    const timeout = AbortSignal.timeout(WAKE_TIMEOUT_MS)
    return ctx.signal === undefined ? timeout : AbortSignal.any([ctx.signal, timeout])
  }

  /** REQ-38: the mail stays unread for the hook notice; a pane binding gets the pane fallback, else the work drops. */
  private async refused(attempt: DeliveryAttempt, ctx: DeliveryHandlerContext, reason: string): Promise<DeliveryResult> {
    if (this.lastRefusal.get(attempt.bindingId) !== reason) {
      this.lastRefusal.set(attempt.bindingId, reason)
      process.stderr.write(`ttt: wake for ${attempt.recipient} refused: ${reason}\n`)
    }
    if (attempt.descriptor !== null) return { op: "finish", completed: 0, retried: 0, dropped: 0 }
    return ctx.finish({ accepted: [], rest: DeliveryMode.Drop })
  }

  /** CLI subscribers: after `ttt join`, save the agy route and title the chat. */
  registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
    bus.on(CliEvent.ChatJoined, async({ payload }) => {
      const route = parseRoute(payload.route)
      if (payload.harness === this.antigravity.kind) await saveAntigravityRoute(ctx.settings)
      await this.title(ctx.settings, payload.harness, payload.chat, route, payload.actor.teammate)
    })
  }
}

function parseRoute(route: string | null): Record<string, string> | null {
  if (route === null) return null
  try {
    return JSON.parse(route) as Record<string, string>
  } catch {
    return null
  }
}

/** Creates the `@ttt/harnesses` `TttModule`: setup command, wake delivery, Antigravity seat probe, CLI subscribers. */
export function createHarnessesModule(options: HarnessesModuleOptions = {}): TttModule {
  const registry = new HarnessRegistry(options.antigravityPresenceDir)
  const setupCommand = new HarnessSetup(options.resolveSetupPaths).command
  return {
    name: "harnesses",
    commands: [setupCommand],
    deliveryHandlers: { wake: registry.wakeDeliveryHandler },
    seatProbe: registry.seatProbe,
    register(host: ModuleHost): void {
      host.registerCommand(setupCommand)
      host.registerWakeDelivery(registry.wakeDeliveryHandler)
      host.registerSeatProbe(registry.seatProbe)
    },
    registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
      registry.registerCliSubscribers(bus, ctx)
    },
  }
}

export const harnessesModule: TttModule = createHarnessesModule()


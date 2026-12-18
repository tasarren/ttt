import { homedir } from "node:os"
import { join } from "node:path"

import type { CliModule } from "@ttt/cli-kit"
import {
  CliEvent,
  DeliveryMode,
  MessagePriority,
  canonicalJson,
  errorMessage,
} from "@ttt/core"
import type {
  BindingProvider,
  CallerEnv,
  CallerResolver,
  ChatKind,
  CliEventMap,
  CommandContext,
  DeliveryAttempt,
  DeliveryHandlerContext,
  DeliveryResult,
  DeliveryWake,
  MessageViewV1,
  ModuleHost,
  ResolvedCaller,
  RecheckedAttempt,
  SeatDescriptor,
  Settings,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { WAKE_TIMEOUT_MS, WakeOutcome } from "./adapter.ts"
import type { HarnessAdapter } from "./adapter.ts"
import { AntigravityHarness } from "./antigravity/index.ts"
import { ClaudeHarness } from "./claude/index.ts"
import { CodexHarness } from "./codex/index.ts"
import { HookRunner } from "./hook.ts"
import { OpenCodeHarness } from "./opencode/index.ts"
import { parseHarnessesJson } from "./presets.ts"
import { HarnessSetup } from "./setup.ts"
import type { SetupPathResolver } from "./setup.ts"

export interface HarnessesModuleOptions {
  antigravityPresenceDir?: string
  resolveSetupPaths?: SetupPathResolver
}

const DEFAULT_PRESENCE_DIR = join(homedir(), ".gemini", "antigravity-cli", "presence")

/** A one-line notice when the recheck returned no message bodies. */
function wakeNotice(recipient: string, rechecked: RecheckedAttempt): string {
  const senders = rechecked.senders
    .map((sender) => (sender.count > 1 ? `${sender.name} (${sender.count})` : sender.name))
    .join(", ")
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

function parseRoute(route: string | null): Record<string, string> | null {
  if (route === null) return null
  try {
    return JSON.parse(route) as Record<string, string>
  } catch {
    return null
  }
}

/**
 * Root of the harness side: holds one adapter per native chat kind and dispatches wakes, route discovery,
 * join/rename titles, cleanup, closed-seat probing, and CLI events to them.
 */
export class HarnessRegistry {
  private readonly adapters: ReadonlyMap<ChatKind, HarnessAdapter>
  readonly claude: ClaudeHarness
  readonly codex: CodexHarness
  readonly opencode: OpenCodeHarness
  readonly antigravity: AntigravityHarness
  /** Last wake refusal per chat binding: REQ-38 logs a repeated failure once until a wake accepts again. */
  private readonly lastRefusal = new Map<string, string>()

  constructor(presenceDir = DEFAULT_PRESENCE_DIR) {
    this.claude = new ClaudeHarness()
    this.codex = new CodexHarness()
    this.opencode = new OpenCodeHarness()
    this.antigravity = new AntigravityHarness(presenceDir)
    const allAdapters: HarnessAdapter[] = [this.claude, this.codex, this.opencode, this.antigravity]
    this.adapters = new Map(allAdapters.map((adapter) => [adapter.kind, adapter]))
  }

  allAdapters(): readonly HarnessAdapter[] {
    return [...this.adapters.values()]
  }

  adapter(kind: string): HarnessAdapter | undefined {
    return this.adapters.get(kind as ChatKind)
  }

  /**
   * Asks the chat's route to start or steer a turn with `text` (REQ-34, REQ-35).
   * Resolves when accepted or busy-skipped; throws without secret/body when refused or unavailable.
   */
  async wake(wake: DeliveryWake, text: string, urgent: boolean, token: string, signal: AbortSignal): Promise<WakeOutcome> {
    const adapter = this.adapter(wake.kind)
    if (adapter === undefined) throw new Error(`no wake route for ${wake.kind}`)
    return adapter.wake({ wake, text, urgent, token, signal })
  }

  /** Discovers a harness chat's non-secret wake route metadata, or null if unsupported/unavailable. */
  async discoverRoute(harness: string, settings: Settings, chat: string): Promise<Record<string, string> | null> {
    const adapter = this.adapter(harness)
    if (adapter === undefined) return null
    return adapter.discoverRoute(settings, chat)
  }

  /** Names the joined/renamed chat after its teammate and returns the chat's title (best effort, silent). */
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

  /** Antigravity closed-seat presence probe. */
  readonly isGone = async(seat: SeatDescriptor): Promise<boolean> => {
    return this.antigravity.isGone(seat)
  }

  /** Unified `BindingProvider` list (priority 1) for native harnesses. */
  bindingProviders(): readonly BindingProvider[] {
    return this.allAdapters().map((adapter): BindingProvider => ({
      kind: adapter.kind,
      priority: 1,
      deliver: (attempt, ctx) => this.handleDelivery(attempt, ctx),
      ...(adapter.kind === this.antigravity.kind ? { isGone: this.isGone } : {}),
      discoverRoute: async(settings, chat) => {
        const route = await adapter.discoverRoute(settings, chat)
        return route === null ? null : canonicalJson(route)
      },
    }))
  }

  /**
   * Resolves native chat identity from `CallerEnv.chats`.
   * Returns a lightweight chat descriptor when a chat env var is present; never touches tmux.
   */
  readonly callerResolver: CallerResolver = async(env: CallerEnv, ctx: CommandContext): Promise<ResolvedCaller | null> => {
    if (env.chats.length === 0) return null
    const picked = env.chats[0]
    if (picked === undefined) return null
    return {
      session: ctx.session,
      senderName: ctx.senderName,
      via: picked.harness,
      claim: null,
      actor: ctx.actor,
    }
  }

  /**
   * CLI subscribers:
   * - `cli.chat.joined`: runs adapter `onJoined` cleanup/route persistence, titles the chat, and ALWAYS emits `cli.chat.titled`
   *   (`title: string | undefined`) so `@ttt/tmux` applies pane labels in one deterministic place.
   * - `cli.teammate.renamed`: updates the chat title for matching chat env vars and emits `cli.chat.titled`.
   * - `cli.teammate.left`: cleans up native wake/title/route files for released bindings.
   */
  registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
    bus.on(CliEvent.ChatJoined, async({ payload }) => {
      const adapter = this.adapter(payload.kind)
      await adapter?.onJoined?.(ctx.settings, payload.chat, payload.replacedBindings, payload.changed)
      const route = parseRoute(payload.route)
      const title = await this.title(ctx.settings, payload.kind, payload.chat, route, payload.actor.teammate)
      bus.emit(CliEvent.ChatTitled, {
        kind: payload.kind,
        teammate: payload.actor.teammate,
        title,
      })
    })

    bus.on(CliEvent.TeammateRenamed, async({ payload }) => {
      const activeChat = ctx.settings.chats[0]
      if (activeChat === undefined) return
      const route = await this.discoverRoute(activeChat.harness, ctx.settings, activeChat.chat)
      const title = await this.title(ctx.settings, activeChat.harness, activeChat.chat, route, payload.actor.teammate)
      bus.emit(CliEvent.ChatTitled, {
        kind: activeChat.harness,
        teammate: payload.actor.teammate,
        title,
      })
    })

    bus.on(CliEvent.TeammateLeft, async({ payload }) => {
      for (const binding of payload.releasedBindings) {
        const adapter = this.adapter(binding.kind)
        await adapter?.onLeft?.(ctx.settings, binding)
      }
    })
  }

  private async handleDelivery(attempt: DeliveryAttempt, ctx: DeliveryHandlerContext): Promise<DeliveryResult> {
    const rechecked = await ctx.recheck()
    if (rechecked === null || rechecked.wake === null || rechecked.refs.length === 0) {
      return { op: "recheck", attempt: null }
    }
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
}

/**
 * Creates the `@ttt/harnesses` `CliModule`:
 * `setup` + `hook` commands, unified `bindingProviders` (priority 1), `callerResolver`,
 * `configParsers["harnesses"]` (strict JSON `{ source, flags }` output), and CLI subscribers.
 */
export function createHarnessesModule(options: HarnessesModuleOptions = {}): CliModule {
  const registry = new HarnessRegistry(options.antigravityPresenceDir)
  const setup = new HarnessSetup(options.resolveSetupPaths, registry.allAdapters())
  const hookRunner = new HookRunner(registry, registry.claude)
  const providers = registry.bindingProviders()
  const configParsers = { harnesses: parseHarnessesJson }

  return {
    name: "harnesses",
    commands: [setup.command, hookRunner.command],
    bindingProviders: providers,
    callerResolver: registry.callerResolver,
    configParsers,
    register(host: ModuleHost): void {
      for (const provider of providers) {
        host.registerBindingProvider(provider)
      }
      host.registerCallerResolver(registry.callerResolver)
      host.registerConfigParser("harnesses", parseHarnessesJson)
    },
    registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
      registry.registerCliSubscribers(bus, ctx)
    },
  }
}

export const harnessesModule: CliModule = createHarnessesModule()

import { homedir } from "node:os"
import { join } from "node:path"

import { errorMessage } from "@ttt/core"
import type {
  CliEventMap,
  CommandContext,
  DeliveryAttempt,
  DeliveryHandlerContext,
  DeliveryResult,
  ModuleHost,
  SetupPaths,
  TttModule,
  WakeDeliveryHandler,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { createAntigravitySeatProbe, saveAntigravityRoute } from "./antigravity.ts"
import { titleChat } from "./chat-title.ts"
import { createSetupCommand } from "./setup.ts"
import { WAKE_TIMEOUT_MS, wakeChat } from "./wake.ts"

export interface HarnessesModuleOptions {
  antigravityPresenceDir?: string
  resolveSetupPaths?: (ctx: CommandContext) => SetupPaths
}

function formatWakeNotice(attempt: DeliveryAttempt, senders: { name: string; count: number }[], unreadTotal: number, urgent: boolean): string {
  const from = senders.map((s) => (s.count > 1 ? `${s.name} (${s.count})` : s.name)).join(", ")
  const tag = urgent ? " [URGENT]" : ""
  return `ttt${tag}: ${unreadTotal} unread for ${attempt.recipient} from ${from}. Run: ttt read`
}

function formatWakeMessages(messages: { ref?: string | null; threadRef?: string | null; threadName?: string | null; messageId: string; sender: { teammate: string }; priority: string; replyExpected: boolean; body: { kind: string; text?: string } }[], unreadTotal: number): string {
  const blocks = messages.map((m) => {
    const id = m.ref ?? m.messageId
    const thread = m.threadRef ?? m.threadName ?? ""
    const tags = [m.priority === "urgent" ? "URGENT" : "", m.replyExpected ? "reply needed" : ""].filter(Boolean).join(" · ")
    const header = [thread, `${m.sender.teammate} ${id}`, tags].filter(Boolean).join(" · ")
    const text = m.body.kind === "inline" ? (m.body.text ?? "") : "(body too large; run ttt read)"
    return `${header}\n${text}`
  })
  const more = unreadTotal > messages.length ? `\n(${unreadTotal - messages.length} more unread; run ttt read)` : ""
  return `${blocks.join("\n---\n")}${more}`
}

/** Builds the daemon `WakeDeliveryHandler` wired into `ModuleRegistry`. */
export function createWakeDeliveryHandler(): WakeDeliveryHandler {
  const lastRefusal = new Map<string, string>()

  return async(attempt: DeliveryAttempt, ctx: DeliveryHandlerContext): Promise<DeliveryResult> => {
    const rechecked = await ctx.recheck()
    if (rechecked === null || rechecked.wake === null || rechecked.refs.length === 0) {
      return { op: "recheck", attempt: null }
    }
    const notice = rechecked.messages.length > 0
      ? formatWakeMessages(rechecked.messages, rechecked.unreadTotal)
      : formatWakeNotice(attempt, rechecked.senders, rechecked.unreadTotal, rechecked.urgent)
    const timeout = AbortSignal.timeout(WAKE_TIMEOUT_MS)
    const signal = ctx.signal === undefined ? timeout : AbortSignal.any([ctx.signal, timeout])
    try {
      const outcome = await wakeChat(rechecked.wake, notice, rechecked.urgent, attempt.token, signal)
      lastRefusal.delete(attempt.bindingId)
      if (outcome === "skipped") {
        await ctx.finish({ accepted: [], rest: "drop" })
        return { op: "recheck", attempt: null }
      }
      const carryBodies = rechecked.wake.kind !== "claude"
      return await ctx.finish({ accepted: rechecked.refs, rest: "drop", ...(carryBodies ? { read: true } : {}) })
    } catch(error) {
      const reason = errorMessage(error)
      if (lastRefusal.get(attempt.bindingId) !== reason) {
        lastRefusal.set(attempt.bindingId, reason)
        process.stderr.write(`ttt: wake for ${attempt.recipient} refused: ${reason}\n`)
      }
      // Fall through to pane fallback when a pane binding exists; otherwise drop without retry.
      if (attempt.descriptor !== null) {
        return { op: "finish", completed: 0, retried: 0, dropped: 0 }
      }
      return await ctx.finish({ accepted: [], rest: "drop" })
    }
  }
}

/** Creates the `@ttt/harnesses` `TttModule` (setup command, wake delivery, Antigravity seat probe, CLI subscribers). */
export function createHarnessesModule(options: HarnessesModuleOptions = {}): TttModule {
  const presenceDir = options.antigravityPresenceDir ?? join(homedir(), ".gemini", "antigravity-cli", "presence")
  const setupCmd = createSetupCommand(options.resolveSetupPaths)
  const wakeHandler = createWakeDeliveryHandler()
  const seatProbe = createAntigravitySeatProbe(presenceDir)

  return {
    name: "harnesses",
    commands: [setupCmd],
    deliveryHandlers: { wake: wakeHandler },
    seatProbe,
    register(host: ModuleHost): void {
      host.registerCommand(setupCmd)
      host.registerWakeDelivery(wakeHandler)
      host.registerSeatProbe(seatProbe)
    },
    registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
      bus.on("cli.chat.joined", async(env) => {
        const { actor, harness, chat, route } = env.payload
        let parsedRoute: Record<string, string> | null = null
        if (route !== null) {
          try {
            parsedRoute = JSON.parse(route) as Record<string, string>
          } catch {
            parsedRoute = null
          }
        }
        if (harness === "antigravity") {
          await saveAntigravityRoute(ctx.settings)
        }
        await titleChat(ctx.settings, harness, chat, parsedRoute, actor.teammate)
      })
    },
  }
}

export const harnessesModule: TttModule = createHarnessesModule()

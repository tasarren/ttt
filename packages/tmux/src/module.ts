import { cliCommand } from "@ttt/cli-kit"
import type { CliModule, CommandDef } from "@ttt/cli-kit"
import { CliError, RuntimeBindingKind, canonicalJson, errorMessage, findBinary } from "@ttt/core"
import type {
  BindingProvider,
  CallerEnv,
  CallerResolver,
  CliEventMap,
  CommandContext,
  DeliveryAttempt,
  DeliveryHandlerContext,
  DeliveryResult,
  RecheckedAttempt,
  RuntimeSettings,
  SeatDescriptor,
  TmuxBindingEvidence,
  TmuxEvidenceV1,
  TmuxTimingOptions,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { buildTmuxCommand } from "./commands/index.ts"
import { generateSeatName } from "./commands/names.ts"
import { isScratchName } from "./commands/normalize-window.ts"
import { seatClaim } from "./commands/tmux-context.ts"
import { tmuxConfigParsers } from "./config.ts"
import { DEFAULT_TMUX_OPTIONS } from "./input.ts"
import { OptionScope, UserOption } from "./options.ts"
import { createRunner } from "./runner.ts"
import { TmuxCliSubscribers } from "./subscribers/cli-subscribers.ts"
import { Tmux } from "./tmux.ts"

/** The stored tmux binding descriptor (`kind: "tmux"`): one server generation, session object and pane. */
type StoredSeatDescriptor = Omit<TmuxEvidenceV1, "version">

/** Normal preparation including the 15 s quiet cap; delivery gets max(5 s, pacing + 2 s). */
const PREPARE_TIMEOUT_MS = 17_000
const DELIVER_FLOOR_MS = 5000
const NO_CALLER_MESSAGE = "ttt needs a registered tmux pane or a joined chat; run ttt join --name NAME"

/**
 * Enabled unless `tmux.enabled` is false; `true` forces it on; `"auto"` (the default) means a `tmux` binary on the
 * caller's PATH, found without a subprocess. No caller environment means nothing to search: disabled.
 */
export async function tmuxEnabled(settings: RuntimeSettings, env?: CallerEnv): Promise<boolean> {
  if (typeof settings.tmux.enabled === "boolean") return settings.tmux.enabled
  if (env === undefined) return false
  return await findBinary("tmux", env.path) !== undefined
}

const writeWarning = (text: string): void => {
  process.stderr.write(`ttt: ${text}\n`)
}

/** One short line for a pane paste (typed input, no bodies). */
function noticeText(attempt: Pick<RecheckedAttempt, "senders" | "unreadTotal" | "urgent" | "refs">): string {
  const senders = attempt.senders.map(({ name, count }) => `${name}(${count})`).join(", ")
  // A queued notice can arrive after the mail was read, so normal notices say an empty read is fine.
  if (attempt.urgent) {
    return `ttt: URGENT from ${senders} [${attempt.refs[0]}]. Run: ttt read`
  }
  return `ttt: ${attempt.refs.length} new from ${senders}; ${attempt.unreadTotal} unread. Run: ttt read (none left means already read)`
}

/** Same server generation, session object and pane/window; labels are not part of the seat. */
function sameSeat(left: StoredSeatDescriptor, right: TmuxBindingEvidence): boolean {
  return canonicalJson(left.server) === canonicalJson(right.server)
    && left.session.id === right.session.id && left.session.created === right.session.created
    && left.pane.id === right.pane.id && left.pane.windowId === right.pane.windowId
}

/**
 * True only on proof: the stored server generation ended, or that same generation lists no such pane (tmux
 * never reuses a pane ID within one server). An unreachable live server or unreadable evidence is not proof.
 */
async function seatGone(tmux: Tmux, seat: StoredSeatDescriptor): Promise<boolean> {
  if (await tmux.inventory.serverAbsent(seat.server)) return true
  const snapshot = await tmux.inventory.identitySnapshot()
  return canonicalJson(snapshot.server) === canonicalJson(seat.server)
    && !snapshot.panes.some((pane) => pane.id === seat.pane.id)
}

function tmuxForSeat(options: TmuxTimingOptions, seat: StoredSeatDescriptor): Tmux {
  return new Tmux(options, createRunner({ socketPath: seat.server.socketPath }))
}

function parseDescriptor(raw: string): StoredSeatDescriptor | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return null
    if (!("server" in parsed) || !("session" in parsed) || !("pane" in parsed)) return null
    return parsed as StoredSeatDescriptor
  } catch {
    return null
  }
}

/**
 * Unified `BindingProvider` (`kind: "tmux"`, `priority: 2`):
 * - `deliver`: quiet wait, GUI drop, recheck, paste, closed-seat release
 * - `isGone`: full server-generation `seatGone` probe
 * - `describe`: resolves live window name for a stored descriptor or teammate name
 * - `isScratchTarget`: identifies hook-named scratch windows (`W-N`) skipped by `send --all`
 */
function createTmuxBindingProvider(
  options: TmuxTimingOptions,
  timing?: { sampleMs?: number; samples?: number; capMs?: number },
): BindingProvider {
  return {
    kind: RuntimeBindingKind.Tmux,
    priority: 2,

    async deliver(attempt: DeliveryAttempt, ctx: DeliveryHandlerContext): Promise<DeliveryResult> {
      const paneBindingId = attempt.paneBindingId!
      const seat = JSON.parse(attempt.descriptor!) as StoredSeatDescriptor
      const tmux = tmuxForSeat(options, seat)
      const stopping = ctx.signal ?? new AbortController().signal
      const retry = (): Promise<DeliveryResult> => ctx.finish({ accepted: [], rest: "retry" })
      try {
        const prepare = AbortSignal.any([stopping, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
        const evidence = await tmux.identity.evidence(seat.pane.id)
        if (!sameSeat(seat, evidence)) {
          throw new Error(`delivery target ${seat.pane.id} changed after preparation`)
        }
        // A GUI seat has no reader on its tty: drop the work without notified_at; the mail stays unread.
        if (await tmux.options.get({ scope: OptionScope.Pane, target: seat.pane.id, key: UserOption.Gui }) !== undefined) {
          return await ctx.finish({ targetBindingId: paneBindingId, accepted: [], rest: "drop" })
        }
        if (!attempt.urgent) {
          await tmux.screen.waitForQuiet(seat.pane.id, timing, prepare)
        }
        const pacing = options.inputSettleMs + options.postPasteMs * Math.max(1, options.enterPresses) + options.postSendMs
        const deliverSignal = AbortSignal.any([stopping, AbortSignal.timeout(Math.max(DELIVER_FLOOR_MS, pacing + 2000))])
        deliverSignal.throwIfAborted()
        if (!sameSeat(seat, await tmux.identity.evidence(seat.pane.id))) {
          throw new Error(`delivery target ${seat.pane.id} changed after preparation`)
        }
        const fresh = await ctx.recheck(paneBindingId)
        if (fresh === null) return { op: "recheck", attempt: null }
        await tmux.input.sendText(seat.pane.id, noticeText(fresh), { quiet: false, signal: deliverSignal })
        return await ctx.finish({ targetBindingId: paneBindingId, accepted: fresh.refs, rest: "drop" })
      } catch(error) {
        if (stopping.aborted) return await retry()
        if (await seatGone(tmux, seat).catch(() => false)) {
          await ctx.release?.(RuntimeBindingKind.Tmux, attempt.descriptor!)
          writeWarning(`released ${attempt.recipient}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat`)
        } else {
          writeWarning(`delivery to ${attempt.recipient} failed: ${errorMessage(error)}`)
        }
        return await retry()
      }
    },

    async isGone(descriptor: SeatDescriptor): Promise<boolean> {
      if (descriptor.kind !== RuntimeBindingKind.Tmux) return false
      const seat = parseDescriptor(descriptor.descriptor)
      if (seat === null) return false
      return seatGone(tmuxForSeat(options, seat), seat)
    },

    async describe(target: string, ctx: CommandContext): Promise<string | null> {
      const seat = parseDescriptor(target)
      if (seat !== null) {
        const seatTmux = tmuxForSeat(ctx.settings.tmux, seat)
        const livePanes = await seatTmux.inventory.listAllPanes().catch(() => [])
        const matched = livePanes.find((pane) => pane.pane === seat.pane.id)
        return matched?.window ?? null
      }
      if (ctx.session === "") return null
      const tmux = new Tmux(ctx.settings.tmux)
      const livePanes = await tmux.inventory.listAllPanes().catch(() => [])
      const matched = livePanes.find((pane) => pane.session === ctx.session && pane.agent === target)
      return matched?.window ?? null
    },

    isScratchTarget(target: string): boolean {
      return isScratchName(target)
    },
  }
}

/**
 * A caller with no chat ID: its registered tmux pane. Stamps its own pane internally without
 * needing `cli.seat.claimed`. The stamped name, else a naming default with no routing meaning:
 * the window name when no live agent in the session holds it, else `WINDOW-N`.
 */
const callerResolver: CallerResolver = async(env, ctx) => {
  if (env.currentPane === undefined) return null
  const tmux = new Tmux(ctx.settings.tmux)
  let detected: Awaited<ReturnType<Tmux["identity"]["detect"]>>
  try {
    detected = await tmux.identity.detect(env.currentPane)
  } catch(error) {
    throw new CliError(`${NO_CALLER_MESSAGE} (${errorMessage(error)})`, 2)
  }
  const stamped = await tmux.options
    .get({ scope: OptionScope.Pane, target: detected.paneId, key: UserOption.Agent })
    .catch(() => undefined)
  let resolvedName = stamped
  const allPanes = await tmux.inventory.listAllPanes().catch(() => [])
  if (resolvedName === undefined) {
    const takenNames = new Set(
      allPanes
        .filter((pane) => pane.session === detected.session)
        .flatMap((pane) => (pane.agent === undefined ? [] : [pane.agent])),
    )
    resolvedName = takenNames.has(detected.windowName)
      ? generateSeatName(detected.windowName, takenNames)
      : detected.windowName
    await tmux.panes.stamp(detected.paneId, allPanes, { agent: resolvedName }).catch(() => undefined)
  }
  return {
    session: detected.session,
    senderName: resolvedName,
    via: detected.via,
    claim: await seatClaim(tmux, detected.paneId, detected.session, resolvedName),
    actor: null,
  }
}

/**
 * Best-effort tmux mirrors of domain-pure CLI events.
 * Constructs one `Tmux` instance and one `TmuxCliSubscribers` owner per registration.
 */
function registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
  const tmux = new Tmux(ctx.settings.tmux)
  const subscribers = new TmuxCliSubscribers(tmux, ctx.settings, {
    timing: ctx.settings.tmux,
    badges: ctx.settings.tmux.badges,
  })
  subscribers.register(bus)
}

export const tmuxCommand: CommandDef = { name: "tmux", build: buildTmuxCommand }

export const TMUX_DISABLED = "tmux is disabled (tmux.enabled: false in config, or no tmux on PATH)"

/** Mounted by the composition root in place of `tmuxCommand` when the module is disabled. */
export const disabledTmuxCommand: CommandDef = {
  name: "tmux",
  build: () => cliCommand("tmux", `usage: ttt tmux ...\n${TMUX_DISABLED}`, "disabled")
    .allowUnknownOption()
    .allowExcessArguments()
    .helpOption(false)
    .action(() => {
      throw new CliError(TMUX_DISABLED, 2)
    }),
}

/** `tmux`: the daemon's timing snapshot; `timing`: the quiet gate, shortened by tests. */
export function createTmuxModule(options: {
  tmux?: TmuxTimingOptions
  timing?: { sampleMs?: number; samples?: number; capMs?: number }
} = {}): CliModule {
  const timingOptions = options.tmux ?? DEFAULT_TMUX_OPTIONS
  return {
    name: "tmux",
    optional: true,
    isEnabled: tmuxEnabled,
    commands: [tmuxCommand],
    callerResolver,
    bindingProviders: [createTmuxBindingProvider(timingOptions, options.timing)],
    configParsers: tmuxConfigParsers,
    registerCliSubscribers,
  }
}

export const tmuxModule: CliModule = createTmuxModule()

import { CliError, canonicalJson, cliCommand, errorMessage, findBinary } from "@ttt/core"
import type {
  CallerEnv, CallerResolver, CliEventMap, CommandContext, CommandDef, DeliveryAttempt, PaneDeliveryHandler, RecheckedAttempt,
  RuntimeSettings, SeatProbe, TmuxBindingEvidence, TmuxEvidenceV1, TmuxTimingOptions, TttModule,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { buildTmuxCommand } from "./commands/index.ts"
import { generateSeatName } from "./commands/names.ts"
import { seatClaim } from "./commands/tmux-context.ts"
import { DEFAULT_TMUX_OPTIONS } from "./input.ts"
import { OptionScope, UserOption } from "./options.ts"
import { createRunner } from "./runner.ts"
import { Tmux } from "./tmux.ts"

/** The stored tmux binding descriptor (`kind: "tmux"`): one server generation, session object and pane. */
type Descriptor = Omit<TmuxEvidenceV1, "version">

/** SPEC: normal preparation including the 15 s quiet cap; delivery gets max(5 s, pacing + 2 s). */
const PREPARE_TIMEOUT_MS = 17_000
const DELIVER_FLOOR_MS = 5000
const NONE = "ttt needs a registered tmux pane or a joined chat; run ttt join --name NAME"

/**
 * Enabled unless `tmux.enabled` is false; `true` forces it on; `"auto"` (the default) means a `tmux` binary on the
 * caller's PATH, found without a subprocess. No caller environment means nothing to search: disabled.
 */
export async function tmuxEnabled(settings: RuntimeSettings, env?: CallerEnv): Promise<boolean> {
  if (typeof settings.tmux.enabled === "boolean") return settings.tmux.enabled
  return env !== undefined && await findBinary("tmux", env.path) !== undefined
}

const warn = (text: string): void => { process.stderr.write(`ttt: ${text}\n`) }

/** One short line for a pane paste (typed input, no bodies). */
function noticeText(attempt: Pick<RecheckedAttempt, "senders" | "unreadTotal" | "urgent" | "refs">): string {
  const senders = attempt.senders.map(({ name, count }) => `${name}(${count})`).join(", ")
  // A queued notice can arrive after the mail was read, so normal notices say an empty read is fine.
  return attempt.urgent ? `ttt: URGENT from ${senders} [${attempt.refs[0]}]. Run: ttt read`
    : `ttt: ${attempt.refs.length} new from ${senders}; ${attempt.unreadTotal} unread. Run: ttt read (none left means already read)`
}

/** Same server generation, session object and pane/window; labels are not part of the seat. */
function sameSeat(left: Descriptor, right: TmuxBindingEvidence): boolean {
  return canonicalJson(left.server) === canonicalJson(right.server)
    && left.session.id === right.session.id && left.session.created === right.session.created
    && left.pane.id === right.pane.id && left.pane.windowId === right.pane.windowId
}

/**
 * True only on proof: the stored server generation ended, or that same generation lists no such pane (tmux
 * never reuses a pane ID within one server). An unreachable live server or unreadable evidence is not proof.
 */
async function seatGone(tmux: Tmux, seat: Descriptor): Promise<boolean> {
  if (await tmux.inventory.serverAbsent(seat.server)) return true
  const snapshot = await tmux.inventory.identitySnapshot()
  return canonicalJson(snapshot.server) === canonicalJson(seat.server) && !snapshot.panes.some((pane) => pane.id === seat.pane.id)
}

const seatTmux = (options: TmuxTimingOptions, seat: Descriptor): Tmux => new Tmux(options, createRunner({ socketPath: seat.server.socketPath }))

/**
 * Pastes one notice into a verified seat: re-observe the exact seat, skip a GUI seat, wait for quiet unless urgent,
 * revalidate, recheck the claim on the writer, then paste. A verified-gone seat releases its binding.
 */
function paneDelivery(options: TmuxTimingOptions, timing?: { sampleMs?: number; samples?: number; capMs?: number }): PaneDeliveryHandler {
  return async(attempt: DeliveryAttempt, ctx) => {
    const paneBindingId = attempt.paneBindingId!
    const seat = JSON.parse(attempt.descriptor!) as Descriptor
    const tmux = seatTmux(options, seat)
    const stopping = ctx.signal ?? new AbortController().signal
    const retry = (): ReturnType<typeof ctx.finish> => ctx.finish({ accepted: [], rest: "retry" })
    try {
      const prepare = AbortSignal.any([stopping, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
      const evidence = await tmux.identity.evidence(seat.pane.id)
      // The stored binding names one server generation and session object; a reused pane ID elsewhere refuses.
      if (!sameSeat(seat, evidence)) throw new Error(`delivery target ${seat.pane.id} changed after preparation`)
      // A GUI seat has no reader on its tty: drop the work without notified_at; the mail stays unread.
      if (await tmux.options.get({ scope: OptionScope.Pane, target: seat.pane.id, key: UserOption.Gui }) !== undefined) {
        return await ctx.finish({ targetBindingId: paneBindingId, accepted: [], rest: "drop" })
      }
      if (!attempt.urgent) await tmux.screen.waitForQuiet(seat.pane.id, timing, prepare)
      const pacing = options.inputSettleMs + options.postPasteMs * Math.max(1, options.enterPresses) + options.postSendMs
      const deliver = AbortSignal.any([stopping, AbortSignal.timeout(Math.max(DELIVER_FLOOR_MS, pacing + 2000))])
      deliver.throwIfAborted()
      if (!sameSeat(seat, await tmux.identity.evidence(seat.pane.id))) throw new Error(`delivery target ${seat.pane.id} changed after preparation`)
      // Verify the exact pane binding still belongs to the claimed recipient after final tmux evidence, immediately before paste.
      const fresh = await ctx.recheck(paneBindingId)
      if (fresh === null) return { op: "recheck", attempt: null }
      await tmux.input.sendText(seat.pane.id, noticeText(fresh), { quiet: false, signal: deliver })
      return await ctx.finish({ targetBindingId: paneBindingId, accepted: fresh.refs, rest: "drop" })
    } catch(error) {
      // An aborted or failed paste may still have landed: retry keeps the original batch time.
      if (stopping.aborted) return await retry()
      // A verified-gone seat ends its binding; the work retries and waits for the teammate's next pane or chat.
      if (await seatGone(tmux, seat).catch(() => false)) {
        await ctx.release?.("tmux", attempt.descriptor!)
        warn(`released ${attempt.recipient}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat`)
      } else warn(`delivery to ${attempt.recipient} failed: ${errorMessage(error)}`)
      return await retry()
    }
  }
}

/** Closed-pane sweep: true only on proof the stored tmux seat is gone. Other kinds belong to other modules. */
function seatProbe(options: TmuxTimingOptions): SeatProbe {
  return async({ kind, descriptor }) => {
    if (kind !== "tmux") return false
    const seat = JSON.parse(descriptor) as Descriptor
    return seatGone(seatTmux(options, seat), seat)
  }
}

/**
 * A caller with no chat ID: its registered tmux pane (DEC-144, DEC-146). The stamped name, else a naming default
 * with no routing meaning: the window name when no live agent in the session holds it, else `WINDOW-N`.
 */
const callerResolver: CallerResolver = async(env, ctx) => {
  if (env.currentPane === undefined) return null
  const tmux = new Tmux(ctx.settings.tmux)
  let detected: Awaited<ReturnType<Tmux["identity"]["detect"]>>
  try {
    detected = await tmux.identity.detect(env.currentPane)
  } catch(error) {
    throw new CliError(`${NONE} (${errorMessage(error)})`, 2)
  }
  const stamped = await tmux.options.get({ scope: OptionScope.Pane, target: detected.paneId, key: UserOption.Agent }).catch(() => undefined)
  let name = stamped
  if (name === undefined) {
    const taken = new Set((await tmux.inventory.listAllPanes().catch(() => [])).filter((pane) => pane.session === detected.session)
      .flatMap((pane) => (pane.agent === undefined ? [] : [pane.agent])))
    name = taken.has(detected.windowName) ? generateSeatName(detected.windowName, taken) : detected.windowName
  }
  return { session: detected.session, senderName: name, windowName: detected.windowName, senderPane: detected.paneId,
    via: detected.via, claim: await seatClaim(tmux, detected.paneId, detected.session, name), actor: null }
}

/** `opencode | Senior @ fix labels`; the join stamp `Senior-DDMMYY_HHMM-` is dropped unless nothing follows it. */
export function labelText(harness: string, teammate: string, title: string | undefined): string {
  const stamp = new RegExp(`^${teammate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{6}_\\d{4}-(?=.)`, "i")
  const short = title?.trim().replace(stamp, "") ?? ""
  return short === "" ? `${harness} | ${teammate}` : `${harness} | ${teammate} @ ${short}`
}

const isPane = (pane: string | undefined): pane is string => pane !== undefined && /^%\d+$/.test(pane)

/**
 * Best-effort tmux mirrors of CLI events. Pane writes need a pane (`paneId` or `$TMUX_PANE`); badges and leave
 * address tmux by session or stored socket, because OpenCode strips TMUX_PANE. Failures never fail the command.
 */
function registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
  const tmux = new Tmux(ctx.settings.tmux)
  const stampAgent = async(pane: string | undefined, agent: string): Promise<void> => {
    if (!isPane(pane)) return
    await tmux.panes.stamp(pane, await tmux.inventory.listAllPanes(), { agent }).catch(() => undefined)
  }
  bus.on("cli.seat.claimed", ({ payload }) => stampAgent(payload.paneId, payload.teammate))
  bus.on("cli.chat.joined", ({ payload }) => stampAgent(payload.paneId, payload.actor.teammate))
  bus.on("cli.chat.shown", async({ payload }) => {
    const pane = payload.paneId ?? ctx.settings.currentPane
    if (isPane(pane)) await tmux.panes.label(pane, payload.label === "" ? null : payload.label).catch(() => undefined)
  })
  bus.on("cli.read.gui", async({ payload }) => {
    if (isPane(payload.paneId)) await tmux.options.set({ scope: OptionScope.Pane, target: payload.paneId, key: UserOption.Gui }, "1").catch(() => undefined)
  })
  bus.on("cli.teammate.left", async({ payload }) => {
    for (const descriptor of payload.panes) {
      const seat = JSON.parse(descriptor) as Descriptor
      await seatTmux(ctx.settings.tmux, seat).options.unset({ scope: OptionScope.Pane, target: seat.pane.id, key: UserOption.Agent }).catch(() => undefined)
    }
  })
  bus.on("cli.command.finished", async({ payload }) => {
    if (!payload.mutating || !ctx.settings.tmux.badges || payload.directory === undefined || payload.session === "") return
    await syncBadges(tmux, payload.session, payload.directory).catch(async(error: unknown) => {
      // No tmux session for this board session (chat outside tmux): nothing to badge, nothing to report.
      if (await tmux.inventory.hasSession(payload.session).catch(() => false)) warn(`badge sync skipped: ${errorMessage(error)}`)
    })
  })
}

/**
 * Copies unread counters into the `@ttt_unread` window option: a window's badge sums the mailboxes of every agent
 * stamped in it. One `list-windows` and one pane read, writes only what differs, then one status redraw.
 */
async function syncBadges(tmux: Tmux, session: string, found: NonNullable<CliEventMap["cli.command.finished"]["directory"]>): Promise<void> {
  const [badges, live] = await Promise.all([tmux.inventory.listBadges(session), tmux.inventory.listAllPanes()])
  const counts = new Map<string, number>()
  for (const item of found.unread) {
    const name = found.teammates.find((teammate) => teammate.id === item.teammateId)?.name
    if (name !== undefined) counts.set(name, item.count)
  }
  const writes: Promise<void>[] = []
  for (const window of badges) {
    let wanted = 0
    for (const pane of live) {
      if (pane.windowId === window.id && pane.agent !== undefined) wanted += counts.get(pane.agent) ?? 0
    }
    if (wanted === window.unread) continue
    const ref = { scope: OptionScope.Window, target: window.id, key: UserOption.Unread } as const
    writes.push(wanted === 0 ? tmux.options.unset(ref) : tmux.options.set(ref, String(wanted)))
  }
  if (writes.length === 0) return
  await Promise.all(writes)
  await tmux.screen.refreshStatus(session)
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
export function createTmuxModule(options: { tmux?: TmuxTimingOptions; timing?: { sampleMs?: number; samples?: number; capMs?: number } } = {}): TttModule {
  const tmux = options.tmux ?? DEFAULT_TMUX_OPTIONS
  return {
    name: "tmux",
    optional: true,
    isEnabled: tmuxEnabled,
    commands: [tmuxCommand],
    callerResolver,
    deliveryHandlers: { pane: paneDelivery(tmux, options.timing) },
    seatProbe: seatProbe(tmux),
    registerCliSubscribers,
  }
}

export const tmuxModule: TttModule = createTmuxModule()

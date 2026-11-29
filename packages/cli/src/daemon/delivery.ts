import { DELIVERY_RECIPIENT_LIMIT, canonicalJson } from "@ttt/board"
import type { DeliveryAttempt, DeliveryJob, DeliveryResult, DeliveryWindows } from "@ttt/board"
import { OptionScope, Tmux, UserOption, createRunner } from "@ttt/tmux"
import type { IdentitySnapshot, TmuxBindingEvidence, TmuxOptions } from "@ttt/tmux"
import { WAKE_TIMEOUT_MS, wakeChat } from "./wake.ts"
import type { WakeCancel } from "./wake.ts"

export const DeliveryKind = { Ready: "ready", Gui: "gui" } as const
export type DeliveryKind = (typeof DeliveryKind)[keyof typeof DeliveryKind]

export interface DeliveryPreparation {
  kind: DeliveryKind
  /** The exact seat this preparation observed; delivery revalidates it before pasting. */
  evidence: TmuxBindingEvidence
}

/** The prepared seat changed, so a paste could land in a different session or window. */
export class DeliveryStaleError extends Error {
  constructor(paneId: string) {
    super(`delivery target ${paneId} changed after preparation`)
    this.name = "DeliveryStaleError"
  }
}

/**
 * Secondary delivery primitives for verified seats. Targets are exact pane ids, never names:
 * preparation re-observes the seat, suppresses a GUI seat, and waits for quiet off the writer;
 * delivery revalidates the same evidence immediately before the paste.
 */
export class Delivery {
  private readonly tmux: Tmux
  private readonly timing: { sampleMs?: number; samples?: number; capMs?: number } | undefined

  constructor(tmux: Tmux, timing?: { sampleMs?: number; samples?: number; capMs?: number }) {
    this.tmux = tmux
    this.timing = timing
  }

  /** Verifies the exact seat, reports a GUI seat instead of pasting, then waits for quiet unless urgent. */
  async prepare(paneId: string, signal?: AbortSignal, quiet = true): Promise<DeliveryPreparation> {
    signal?.throwIfAborted()
    // identifyPane is the only stable binding entry: ambiguity, absence and a session change all refuse.
    const evidence = await this.tmux.identity.evidence(paneId)
    signal?.throwIfAborted()
    if (await this.isGui(paneId)) return { kind: DeliveryKind.Gui, evidence }
    if (quiet) await this.tmux.screen.waitForQuiet(paneId, this.timing, signal)
    return { kind: DeliveryKind.Ready, evidence }
  }

  /** Revalidates the prepared seat and pastes. A GUI preparation never pastes; a moved seat refuses. */
  async deliver(prepared: DeliveryPreparation, text: string, signal?: AbortSignal): Promise<void> {
    if (prepared.kind === DeliveryKind.Gui) return
    signal?.throwIfAborted()
    const paneId = prepared.evidence.pane.id
    const current = await this.tmux.identity.evidence(paneId)
    if (!sameSeat(prepared.evidence, current)) throw new DeliveryStaleError(paneId)
    await this.tmux.input.sendText(paneId, text, { quiet: false, ...(signal === undefined ? {} : { signal }) })
  }

  /** A pane stamped `@ttt_gui` has no reader on its tty, so a paste would land in the void. */
  private async isGui(paneId: string): Promise<boolean> {
    return await this.tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }) !== undefined
  }
}

/** Same server generation, session object and pane/window; labels are not part of the seat. */
function sameSeat(left: TmuxBindingEvidence, right: TmuxBindingEvidence): boolean {
  return left.server.socketPath === right.server.socketPath
    && left.server.bootId === right.server.bootId
    && left.server.pid === right.server.pid
    && left.server.startTime === right.server.startTime
    && left.session.id === right.session.id
    && left.session.created === right.session.created
    && left.pane.id === right.pane.id
    && left.pane.windowId === right.pane.windowId
}

/**
 * True only on proof: the stored server generation ended, or that same generation lists no such pane (tmux
 * never reuses a pane ID within one server). An unreachable live server or unreadable evidence is not proof.
 */
export async function seatGone(tmux: Tmux, seat: Descriptor, inventory = (): Promise<IdentitySnapshot> => tmux.inventory.identitySnapshot()): Promise<boolean> {
  if (await tmux.inventory.serverAbsent(seat.server)) return true
  const snapshot = await inventory()
  return canonicalJson(snapshot.server) === canonicalJson(seat.server) && !snapshot.panes.some((pane) => pane.id === seat.pane.id)
}

/** SPEC: normal preparation including the 15 s quiet cap; delivery gets max(5 s, pacing + 2 s). */
export const PREPARE_TIMEOUT_MS = 17_000
const DELIVER_FLOOR_MS = 5000

export type Descriptor = { server: { socketPath: string; bootId: string; pid: number; startTime: string }; session: { id: string; created: string }; pane: { id: string; windowId: string } }
type SchedulerOptions = {
  /** Runs one delivery job on the writer with daemon-stamped live sockets and clock. */
  post: (job: DeliveryJob) => Promise<DeliveryResult>
  windows: DeliveryWindows
  /** `tmux.enabled`: paste into pane seats. */
  panes: boolean
  /** `wake.enabled`: wake routed chats first (REQ-34, REQ-40). */
  wake: boolean
  tmux: TmuxOptions
  timing?: { sampleMs?: number; samples?: number; capMs?: number }
}

/** One short line: the recipient spends tokens on the batch, not on the interruption. */
export function noticeText(attempt: DeliveryAttempt): string {
  const senders = attempt.senders.map(({ name, count }) => `${name}(${count})`).join(", ")
  // A queued notice can arrive after the mail was read, so normal notices say an empty read is fine.
  return attempt.urgent ? `ttt: URGENT from ${senders} [${attempt.refs[0]}]. Run: ttt read`
    : `ttt: ${attempt.refs.length} new from ${senders}; ${attempt.unreadTotal} unread. Run: ttt read (none left means already read)`
}

/**
 * Daemon-owned active delivery: claims due work on the writer, prepares and pastes off the writer, then
 * finishes the exact attempt. One claim runs at a time; triggers while it runs coalesce into one more.
 */
export class DeliveryScheduler {
  private readonly options: SchedulerOptions
  private readonly stopping = new AbortController()
  private readonly attempts = new Set<Promise<void>>()
  private timer: NodeJS.Timeout | undefined
  private claiming: Promise<void> | null = null
  private again = false
  /** Last wake failure per chat binding: REQ-38 logs a repeated failure once until a wake accepts again. */
  private readonly failing = new Map<string, string>()
  /** Accepted wakes the route can still withdraw, by token; each claim cancels those whose mail is all read. */
  private readonly queued = new Map<string, { bindingId: string; refs: string[]; cancel: WakeCancel }>()

  constructor(options: SchedulerOptions) {
    this.options = options
  }

  /** Sole ownership is established: clear abandoned attempts, then claim. */
  async start(): Promise<void> {
    await this.options.post({ op: "reset" })
    this.kick()
  }

  /** A hint that eligibility may have changed; never a reservation. */
  kick(): void {
    if (this.stopping.signal.aborted) return
    if (this.claiming !== null) { this.again = true; return }
    this.claiming = this.claim().catch((error: unknown) => {
      process.stderr.write(`ttt: delivery claim failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }).finally(() => {
      this.claiming = null
      if (this.again) { this.again = false; this.kick() }
    })
  }

  /** Stops claiming and aborts attempts; each aborted attempt still records its retry before this resolves. */
  async stop(): Promise<void> {
    this.stopping.abort()
    clearTimeout(this.timer)
    await this.claiming
    await Promise.all(this.attempts)
  }

  private async claim(): Promise<void> {
    // Withdrawal is best effort; it must never block new deliveries.
    await this.withdrawStale().catch((error: unknown) => {
      process.stderr.write(`ttt: withdrawing read wakes failed: ${error instanceof Error ? error.message : String(error)}\n`)
    })
    const result = await this.options.post({ op: "claim", windows: this.options.windows, recipients: DELIVERY_RECIPIENT_LIMIT - this.attempts.size,
      panes: this.options.panes, wake: this.options.wake })
    if (result.op !== "claim" || this.stopping.signal.aborted) return
    clearTimeout(this.timer)
    if (result.nextMs !== null) this.timer = setTimeout(() => { this.kick() }, Math.max(0, result.nextMs - Date.now()))
    for (const attempt of result.attempts) {
      const running: Promise<void> = this.attempt(attempt).catch((error: unknown) => {
        // The finish itself failed (writer gone): the token stays until the next owner's reset.
        process.stderr.write(`ttt: delivery attempt for ${attempt.recipient} unresolved: ${error instanceof Error ? error.message : String(error)}\n`)
      }).finally(() => { this.attempts.delete(running); this.kick() })
      this.attempts.add(running)
    }
  }

  /**
   * A queued wake whose mail was all read (or expired) would wake the chat for nothing: withdraw it. Read marks
   * kick a claim, so this runs right after the read. ponytail: entries live in memory; a daemon restart forgets
   * them and those wakes still arrive late.
   */
  private async withdrawStale(): Promise<void> {
    if (this.queued.size === 0) return
    const entries = [...this.queued]
    const result = await this.options.post({ op: "unread", wakes: entries.map(([, { bindingId, refs }]) => ({ bindingId, refs })) })
    if (result.op !== "unread") return
    await Promise.all(entries.map(async([token, { cancel }], index) => {
      if (result.unread[index]!.length > 0) return
      this.queued.delete(token)
      await cancel(AbortSignal.any([this.stopping.signal, AbortSignal.timeout(WAKE_TIMEOUT_MS)])).catch((error: unknown) => {
        process.stderr.write(`ttt: withdrawing a read wake failed: ${error instanceof Error ? error.message : String(error)}\n`)
      })
    }))
  }

  private async attempt(attempt: DeliveryAttempt): Promise<void> {
    const finish = async(accepted: string[], rest: "retry" | "drop"): Promise<void> => {
      await this.options.post({ op: "finish", token: attempt.token, bindingId: attempt.bindingId, accepted, rest })
    }
    if (attempt.wake !== null) {
      try {
        const cancel = await wakeChat(attempt.wake, noticeText(attempt), attempt.urgent, attempt.token, AbortSignal.any([this.stopping.signal, AbortSignal.timeout(WAKE_TIMEOUT_MS)]))
        if (cancel !== null && !attempt.urgent) this.queued.set(attempt.token, { bindingId: attempt.bindingId, refs: attempt.refs, cancel })
        this.failing.delete(attempt.bindingId)
        await finish(attempt.refs, "drop")
        return
      } catch(error) {
        if (this.stopping.signal.aborted) { await finish([], "retry"); return }
        const reason = error instanceof Error ? error.message : String(error)
        if (this.failing.get(attempt.bindingId) !== reason) process.stderr.write(`ttt: wake for ${attempt.recipient} refused: ${reason}\n`)
        this.failing.set(attempt.bindingId, reason)
        // REQ-38: the mail stays unread for the hook notice. ponytail: no pane drops the work instead of
        // retrying a dead route every 2 s; the next arrival wakes again.
        if (attempt.descriptor === null) { await finish([], "drop"); return }
      }
    }
    const seat = JSON.parse(attempt.descriptor!) as Descriptor
    const tmux = new Tmux(this.options.tmux, createRunner({ socketPath: seat.server.socketPath }))
    try {
      const delivery = new Delivery(tmux, this.options.timing)
      const prepared = await delivery.prepare(seat.pane.id, AbortSignal.any([this.stopping.signal, AbortSignal.timeout(PREPARE_TIMEOUT_MS)]), !attempt.urgent)
      // The stored binding names one server generation and session object; a reused pane ID elsewhere refuses.
      if (!sameSeat(prepared.evidence, { ...seat, session: { ...seat.session, name: prepared.evidence.session.name } })) throw new DeliveryStaleError(seat.pane.id)
      // A GUI seat has no reader on its tty: drop the work without notified_at; the mail stays unread.
      if (prepared.kind === DeliveryKind.Gui) { await finish([], "drop"); return }
      const { inputSettleMs, postPasteMs, enterPresses, postSendMs } = this.options.tmux
      const pacing = inputSettleMs + postPasteMs * Math.max(1, enterPresses) + postSendMs
      await delivery.deliver(prepared, noticeText(attempt), AbortSignal.any([this.stopping.signal, AbortSignal.timeout(Math.max(DELIVER_FLOOR_MS, pacing + 2000))]))
      await finish(attempt.refs, "drop")
    } catch(error) {
      // An aborted or failed paste may still have landed: retry keeps the original batch time.
      if (this.stopping.signal.aborted) { await finish([], "retry"); return }
      // A verified-gone seat ends its binding; the work retries and waits for the teammate's next pane or chat.
      if (await seatGone(tmux, seat).catch(() => false)) {
        await this.options.post({ op: "release", kind: "tmux", descriptor: attempt.descriptor! })
        process.stderr.write(`ttt: released ${attempt.recipient}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat\n`)
      } else process.stderr.write(`ttt: delivery to ${attempt.recipient} failed: ${error instanceof Error ? error.message : String(error)}\n`)
      await finish([], "retry")
    }
  }
}

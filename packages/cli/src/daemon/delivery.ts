import { DELIVERY_RECIPIENT_LIMIT, canonicalJson } from "@ttt/board"
import type { DeliveryAttempt, DeliveryJob, DeliveryResult, MessageViewV1, QuietWindow } from "@ttt/board"
import { OptionScope, Tmux, UserOption, createRunner } from "@ttt/tmux"
import type { IdentitySnapshot, TmuxBindingEvidence, TmuxOptions } from "@ttt/tmux"
import { WAKE_TIMEOUT_MS, wakeChat } from "./wake.ts"
import { errorMessage } from "../cli-error.ts"
import { formatBatch } from "../commands/inbox.ts"
import { shown } from "../commands/messages.ts"

/** One daemon log line on stderr, prefixed `ttt: `. */
export function warn(text: string): void {
  process.stderr.write(`ttt: ${text}\n`)
}

const DeliveryKind = { Ready: "ready", Gui: "gui" } as const
type DeliveryKind = (typeof DeliveryKind)[keyof typeof DeliveryKind]

interface DeliveryPreparation {
  kind: DeliveryKind
  /** The exact seat this preparation observed; delivery revalidates it before pasting. */
  evidence: TmuxBindingEvidence
}

/** The prepared seat changed, so a paste could land in a different session or window. */
class DeliveryStaleError extends Error {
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
class Delivery {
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

  /** Revalidates the prepared seat immediately before the final eligibility check and paste. */
  async revalidate(prepared: DeliveryPreparation, signal?: AbortSignal): Promise<void> {
    if (prepared.kind === DeliveryKind.Gui) return
    signal?.throwIfAborted()
    const paneId = prepared.evidence.pane.id
    const current = await this.tmux.identity.evidence(paneId)
    if (!sameSeat(prepared.evidence, current)) throw new DeliveryStaleError(paneId)
  }

  /** Pastes into an already-revalidated seat. */
  async paste(paneId: string, text: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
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
const PREPARE_TIMEOUT_MS = 17_000
const DELIVER_FLOOR_MS = 5000

export type Descriptor = { server: { socketPath: string; bootId: string; pid: number; startTime: string }; session: { id: string; created: string }; pane: { id: string; windowId: string } }
type SchedulerOptions = {
  /** Runs one delivery job on the writer with daemon-stamped live sockets and clock. */
  post: (job: DeliveryJob) => Promise<DeliveryResult>
  /** Quiet window for normal reply-needed mail (`quietWindow` in settings.ts). */
  window: QuietWindow
  /** `tmux.enabled`: paste into pane seats. */
  panes: boolean
  /** `wake.enabled`: wake routed chats first (REQ-34, REQ-40). */
  wake: boolean
  tmux: TmuxOptions
  timing?: { sampleMs?: number; samples?: number; capMs?: number }
}

/** One short line for a pane paste (typed input, no bodies). */
function noticeText(attempt: DeliveryAttempt): string {
  const senders = attempt.senders.map(({ name, count }) => `${name}(${count})`).join(", ")
  // A queued notice can arrive after the mail was read, so normal notices say an empty read is fine.
  return attempt.urgent ? `ttt: URGENT from ${senders} [${attempt.refs[0]}]. Run: ttt read`
    : `ttt: ${attempt.refs.length} new from ${senders}; ${attempt.unreadTotal} unread. Run: ttt read (none left means already read)`
}

/**
 * A chat wake is a stored turn, so it carries the claimed mail in full, formatted like `ttt read`, and the mail
 * counts as read once the route accepts: the recipient needs no `ttt read` request. Names are labelled for the
 * recipient's session. `bodies` holds streamed bodies; a body over the frame limit without one points at `ttt thread`.
 * The Claude wake hook formats its own read through this too, so the message format has one caller here.
 */
export function wakeText(messages: MessageViewV1[], remaining: number, session: string, bodies = new Map<string, string>()): string {
  const text = new Map(messages.map((m) => [m.messageId, bodies.get(m.messageId)
    ?? (m.body.kind === "reference" ? `(body of ${m.body.bytes} bytes; run: ttt thread ${m.messageId} --full)` : "")]))
  return formatBatch(messages.map((m) => shown(m, text, session)), remaining, false)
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
      warn(`delivery claim failed: ${errorMessage(error)}`)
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
    const result = await this.options.post({ op: "claim", window: this.options.window, recipients: DELIVERY_RECIPIENT_LIMIT - this.attempts.size,
      panes: this.options.panes, wake: this.options.wake })
    if (result.op !== "claim" || this.stopping.signal.aborted) return
    clearTimeout(this.timer)
    const { nextMs } = result
    if (nextMs !== null) this.timer = setTimeout(() => { this.kick() }, Math.max(0, nextMs - Date.now()))
    for (const attempt of result.attempts) {
      const running: Promise<void> = this.attempt(attempt).catch((error: unknown) => {
        // The finish itself failed (writer gone): the token stays until the next owner's reset.
        warn(`delivery attempt for ${attempt.recipient} unresolved: ${errorMessage(error)}`)
      }).finally(() => { this.attempts.delete(running); this.kick() })
      this.attempts.add(running)
    }
  }

  /** Recheck the exact claim against `targetBindingId` on the writer and return the rebuilt eligible attempt (with fresh route), or null. */
  private async recheck(attempt: DeliveryAttempt, targetBindingId: string): Promise<(DeliveryAttempt & { messages: MessageViewV1[] }) | null> {
    const checked = await this.options.post({ op: "recheck", token: attempt.token, bindingId: attempt.bindingId, targetBindingId })
    if (checked.op !== "recheck" || checked.attempt === null) return null
    return { ...attempt, ...checked.attempt }
  }

  private async attempt(initial: DeliveryAttempt): Promise<void> {
    let current = initial
    const finish = async(accepted: string[], rest: "retry" | "drop", read = false, targetBindingId?: string): Promise<void> => {
      await this.options.post({ op: "finish", token: current.token, bindingId: current.bindingId,
        ...(targetBindingId === undefined ? {} : { targetBindingId }), accepted, rest, ...(read ? { read } : {}) })
    }
    if (current.wake !== null) {
      const fresh = await this.recheck(current, current.bindingId)
      if (fresh === null || fresh.wake === null) return
      const { wake, messages } = fresh
      current = fresh
      try {
        const session = messages[0]?.recipients.find((r) => r.teammateId === current.recipientId)?.session ?? ""
        // A Claude wake hook reads the mail itself (`ttt hook claude --wake`), so it is accepted as notified only.
        const bodies = wake.kind !== "claude"
        const text = bodies ? wakeText(messages, Math.max(0, current.unreadTotal - messages.length), session) : noticeText(current)
        const outcome = await wakeChat(wake, text, current.urgent, current.token, AbortSignal.any([this.stopping.signal, AbortSignal.timeout(WAKE_TIMEOUT_MS)]))
        this.failing.delete(current.bindingId)
        // Antigravity busy skip is not acceptance: drop pending work without marking notified_at; its Stop hook delivers.
        if (outcome === "skipped") { await finish([], "drop"); return }
        await finish(current.refs, "drop", bodies)
        return
      } catch(error) {
        if (this.stopping.signal.aborted) { await finish([], "retry"); return }
        const reason = errorMessage(error)
        if (this.failing.get(current.bindingId) !== reason) warn(`wake for ${current.recipient} refused: ${reason}`)
        this.failing.set(current.bindingId, reason)
        // REQ-38: the mail stays unread for the hook notice. ponytail: no pane drops the work instead of
        // retrying a dead route every 2 s; the next arrival wakes again.
        if (current.descriptor === null || current.paneBindingId === null) { await finish([], "drop"); return }
      }
    }
    const paneBindingId = current.paneBindingId!
    const seat = JSON.parse(current.descriptor!) as Descriptor
    const tmux = new Tmux(this.options.tmux, createRunner({ socketPath: seat.server.socketPath }))
    try {
      const delivery = new Delivery(tmux, this.options.timing)
      const prepared = await delivery.prepare(seat.pane.id, AbortSignal.any([this.stopping.signal, AbortSignal.timeout(PREPARE_TIMEOUT_MS)]), !current.urgent)
      // The stored binding names one server generation and session object; a reused pane ID elsewhere refuses.
      if (!sameSeat(prepared.evidence, { ...seat, session: { ...seat.session, name: prepared.evidence.session.name } })) throw new DeliveryStaleError(seat.pane.id)
      // A GUI seat has no reader on its tty: drop the work without notified_at; the mail stays unread.
      if (prepared.kind === DeliveryKind.Gui) { await finish([], "drop", false, paneBindingId); return }
      const { inputSettleMs, postPasteMs, enterPresses, postSendMs } = this.options.tmux
      const pacing = inputSettleMs + postPasteMs * Math.max(1, enterPresses) + postSendMs
      const deliverSignal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(Math.max(DELIVER_FLOOR_MS, pacing + 2000))])
      await delivery.revalidate(prepared, deliverSignal)
      // Verify the exact pane binding still belongs to the claimed recipient after final tmux evidence, immediately before paste.
      const fresh = await this.recheck(current, paneBindingId)
      if (fresh === null) return
      current = fresh
      await delivery.paste(prepared.evidence.pane.id, noticeText(current), deliverSignal)
      await finish(current.refs, "drop", false, paneBindingId)
    } catch(error) {
      // An aborted or failed paste may still have landed: retry keeps the original batch time.
      if (this.stopping.signal.aborted) { await finish([], "retry"); return }
      // A verified-gone seat ends its binding; the work retries and waits for the teammate's next pane or chat.
      if (await seatGone(tmux, seat).catch(() => false)) {
        await this.options.post({ op: "release", kind: "tmux", descriptor: current.descriptor! })
        warn(`released ${current.recipient}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat`)
      } else warn(`delivery to ${current.recipient} failed: ${errorMessage(error)}`)
      await finish([], "retry")
    }
  }
}

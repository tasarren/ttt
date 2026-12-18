import { and, count, eq, inArray, sql } from "drizzle-orm"
import { OperationCode, RequestOp, WAIT_RAMP_STEP_S, WaitOutcome } from "@ttt/core"
import type { ActorRef, RequestV1, RetainedResultV1, WaitDeadlineV1, WaitViewV1 } from "@ttt/core"
import { fail, idleStreaks, messages, receipts, teammates, waits } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { NoticeRepository } from "./notice-repository.ts"
import { ViewBuilder } from "./view-builder.ts"

/**
 * Daemon-supplied execution context. Board never reads the host clock or /proc: the daemon samples
 * `bootId`/uptime/wall time and stamps the caller's socket ID plus the socket IDs live right now.
 */
export type WaitContext = { clock: { bootId: string; uptimeMs: number; wallMs: number }; socket: string; live: readonly string[] }
export type WaitRow = typeof waits.$inferSelect
type OpenRequest = Extract<RequestV1, { op: typeof RequestOp.Wait }>
type FinishRequest = Extract<RequestV1, { op: typeof RequestOp.WaitFinish }>
type Effect = () => void
type Deadlined = Pick<WaitRow, "bootId" | "uptimeDeadlineMs" | "wallDeadlineMs">
export type SendWaitInput = { requestId: string; actor: string; audience: string[]; threadId: string; waitId: string; seconds: number }
export type OpenedSendWait = { wait: { waitId: string; durationMs: number; deadline: WaitDeadlineV1 }; after: Effect }

/** Wait admission, claims, linked-read arrivals and completion inside one writer transaction. */
export class WaitRepository {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  static required(context: WaitContext | null): WaitContext {
    if (context === null) fail(OperationCode.InvalidRequest, "waits need a daemon connection")
    return context
  }

  /** The one live-wait rule for refusal and notice suppression: claimed by a live socket and not expired. */
  static covers(row: Deadlined & Pick<WaitRow, "claim">, context: WaitContext): boolean {
    return row.claim !== null && context.live.includes(row.claim) && !WaitRepository.expired(row, context)
  }

  /** Same boot: uptime decides (suspend counts, wall steps do not). After a reboot the wall deadline decides. */
  private static expired(row: Deadlined, { clock }: WaitContext): boolean {
    return row.bootId === clock.bootId ? clock.uptimeMs >= row.uptimeDeadlineMs : clock.wallMs >= row.wallDeadlineMs
  }

  private static deadline(context: WaitContext, durationMs: number): WaitDeadlineV1 {
    const { clock } = context
    return { bootId: clock.bootId, uptimeMs: clock.uptimeMs + durationMs, wallMs: clock.wallMs + durationMs }
  }

  /** Open a read-wait: select ramp or explicit duration and check the idle cap against current unread mail, once. */
  open(request: OpenRequest, now: string, context: WaitContext): { result: RetainedResultV1; after: Effect | null } {
    const { input } = request
    this.requireUnused(input.waitId)
    const actor = this.views.identity(input.actor)
    const streak = this.effectiveStreak(actor.teammateId, input.policy.maxSeconds, context)
    const explicit = input.timeoutSeconds !== null
    const rampSeconds = Math.min(input.policy.seconds + WAIT_RAMP_STEP_S * streak, input.policy.maxSeconds)
    const durationMs = (input.timeoutSeconds ?? rampSeconds) * 1000
    const policy = explicit ? "explicit" as const : "default" as const
    const data = { actor, waitId: input.waitId, policy, durationMs, emptyStreak: streak }
    const idleCapped = !explicit && input.policy.maxIdle > 0 && streak >= input.policy.maxIdle
    if (idleCapped && this.eligibleUnread(actor.teammateId, now) === 0) {
      return { result: { resultVersion: 1, op: "wait", kind: "snapshot", data: { ...data, outcome: "idle-exit", deadline: null } }, after: null }
    }
    const until = WaitRepository.deadline(context, durationMs)
    const after = (): void => {
      this.tx.insert(waits).values({
        id: input.waitId, actorId: actor.teammateId, kind: "any", threadId: null, openedBy: request.requestId, audience: "[]",
        policy, durationMs, bootId: until.bootId, uptimeDeadlineMs: until.uptimeMs, wallDeadlineMs: until.wallMs,
        claim: context.socket, generation: 0, state: "active", reason: null, arrivalRequestId: null,
      }).run()
    }
    return { result: { resultVersion: 1, op: "wait", kind: "snapshot", data: { ...data, outcome: "waiting", deadline: until } }, after }
  }

  /** Send-with-wait admission, inside the send transaction and before the message exists. */
  admitSend(actor: string, targets: readonly string[], waitId: string, context: WaitContext): void {
    this.requireUnused(waitId)
    if (this.mutual(actor, targets, context, null)) fail(OperationCode.MutualWait, "a recipient is waiting on you; answer first")
  }

  /** The thread wait row, written after the send's retained result so its keys exist. */
  openSend(request: SendWaitInput, context: WaitContext): OpenedSendWait {
    const durationMs = request.seconds * 1000
    const until = WaitRepository.deadline(context, durationMs)
    return {
      wait: { waitId: request.waitId, durationMs, deadline: until },
      after: () => {
        this.tx.insert(waits).values({
          id: request.waitId, actorId: request.actor, kind: "thread", threadId: request.threadId, openedBy: request.requestId,
          audience: JSON.stringify(request.audience), policy: "send", durationMs, bootId: until.bootId, uptimeDeadlineMs: until.uptimeMs,
          wallDeadlineMs: until.wallMs, claim: context.socket, generation: 0, state: "active", reason: null, arrivalRequestId: null,
        }).run()
      },
    }
  }

  /**
   * Claim continuation for this socket. Same socket: idempotent. A live foreign socket: CLAIM_CONFLICT.
   * Reclaim bumps the generation and rechecks mutual refusal against the original audience.
   */
  claim(actor: ActorRef, waitId: string, context: WaitContext): WaitViewV1 {
    const row = this.owned(actor, waitId)
    if (row.state !== "active" || row.claim === context.socket) return this.view(row)
    if (row.claim !== null && context.live.includes(row.claim)) fail(OperationCode.ClaimConflict)
    const audience = JSON.parse(row.audience) as string[]
    const refused = row.kind === "thread" && this.mutual(row.actorId, audience, context, row.id)
    const next = refused
      ? { state: "interrupted", reason: OperationCode.MutualWait, claim: null, generation: row.generation }
      : { claim: context.socket, generation: row.generation + 1 }
    this.tx.update(waits).set(next).where(eq(waits.id, row.id)).run()
    return this.view({ ...row, ...next })
  }

  /** A linked consuming read: only the live claimant of an open, unexpired wait may consume. Returns the thread filter. */
  admitRead(actor: ActorRef, waitId: string, context: WaitContext): string | null {
    const row = this.owned(actor, waitId)
    if (row.state !== "active" || row.claim !== context.socket || WaitRepository.expired(row, context)) fail(OperationCode.WaitClosed)
    return row.threadId
  }

  /** A nonempty linked read ends its wait as arrived; an any-mail arrival resets the idle streak. */
  arrived(waitId: string, readRequestId: string): void {
    const row = this.tx.select().from(waits).where(eq(waits.id, waitId)).get()!
    this.tx.update(waits).set({ state: "arrived", arrivalRequestId: readRequestId, claim: null }).where(eq(waits.id, waitId)).run()
    if (row.kind === "any") this.resetStreak(row.actorId)
  }

  /**
   * The single active-to-terminal transition. A timeout before the deadline is refused; an earlier
   * arrival wins and is returned. Only a read-wait timeout extends the idle streak; interruption resets it.
   */
  finish(request: FinishRequest, context: WaitContext): WaitViewV1 {
    const { input } = request
    const row = this.owned(input.actor, input.waitId)
    if (row.state !== "active") return this.view(row)
    if (row.claim !== null && row.claim !== context.socket && context.live.includes(row.claim)) fail(OperationCode.ClaimConflict)
    if (input.outcome === WaitOutcome.TimedOut && !WaitRepository.expired(row, context)) fail(OperationCode.WaitActive)
    this.tx.update(waits).set({ state: input.outcome, claim: null }).where(and(eq(waits.id, row.id), eq(waits.state, "active"))).run()
    if (row.kind === "any") {
      if (input.outcome === WaitOutcome.TimedOut) this.bumpStreak(row.actorId, context)
      else this.resetStreak(row.actorId)
    }
    return this.view({ ...row, state: input.outcome, claim: null })
  }

  private view(row: WaitRow): WaitViewV1 {
    const teammate = this.tx.select({ sessionId: teammates.sessionId }).from(teammates).where(eq(teammates.id, row.actorId)).get()!
    return {
      actor: this.views.identity({ sessionId: teammate.sessionId, teammateId: row.actorId }),
      waitId: row.id,
      state: row.state as WaitViewV1["state"],
      generation: row.generation,
      arrivalRequestId: row.arrivalRequestId,
      reason: row.reason,
    }
  }

  private owned(actor: ActorRef, waitId: string): WaitRow {
    const row = this.tx.select().from(waits).where(eq(waits.id, waitId)).get()
    if (row?.actorId !== actor.teammateId) fail(OperationCode.WaitClosed, "unknown wait")
    return row
  }

  /**
   * Two-party mutual-wait rule: some audience member holds a live, unexpired thread wait whose original
   * audience includes `actor`. Disconnected, expired and closed claims carry no refusal authority.
   */
  private mutual(actor: string, audience: readonly string[], context: WaitContext, except: string | null): boolean {
    const otherRecipients = audience.filter((memberId) => memberId !== actor)
    if (otherRecipients.length === 0) return false
    const activeThreadWaits = this.tx
      .select({
        id: waits.id,
        bootId: waits.bootId,
        uptimeDeadlineMs: waits.uptimeDeadlineMs,
        wallDeadlineMs: waits.wallDeadlineMs,
        claim: waits.claim,
        audience: waits.audience,
      })
      .from(waits)
      .where(and(eq(waits.state, "active"), eq(waits.kind, "thread"), inArray(waits.actorId, otherRecipients)))
      .all()
    return activeThreadWaits.some((waitRow) => {
      if (waitRow.id === except || !WaitRepository.covers(waitRow, context)) return false
      const waitAudience = JSON.parse(waitRow.audience) as string[]
      return waitAudience.includes(actor)
    })
  }

  private eligibleUnread(actor: string, now: string): number {
    const row = this.tx
      .select({ total: count() })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(NoticeRepository.eligibleReceipt(actor, now))
      .get()
    return row?.total ?? 0
  }

  /** A streak older than the configured maximum is a new idle period: effective zero, stored count kept. */
  private effectiveStreak(actor: string, maxSeconds: number, { clock }: WaitContext): number {
    const row = this.tx.select().from(idleStreaks).where(eq(idleStreaks.teammateId, actor)).get()
    if (row === undefined) return 0
    const age = row.bootId === clock.bootId ? clock.uptimeMs - row.uptimeMs : clock.wallMs - row.wallMs
    return age > maxSeconds * 1000 ? 0 : row.count
  }

  private bumpStreak(actor: string, { clock }: WaitContext): void {
    const sample = { bootId: clock.bootId, uptimeMs: clock.uptimeMs, wallMs: clock.wallMs }
    this.tx.insert(idleStreaks).values({ teammateId: actor, count: 1, ...sample })
      .onConflictDoUpdate({ target: idleStreaks.teammateId, set: { count: sql`${idleStreaks.count} + 1`, ...sample } }).run()
  }

  private resetStreak(actor: string): void {
    this.tx.delete(idleStreaks).where(eq(idleStreaks.teammateId, actor)).run()
  }

  private requireUnused(waitId: string): void {
    const used = this.tx.select({ id: waits.id }).from(waits).where(eq(waits.id, waitId)).get() !== undefined
    if (used) fail(OperationCode.InvalidRequest, "wait ID already used")
  }
}

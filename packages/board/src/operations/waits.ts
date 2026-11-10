import { and, eq, sql } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { WAIT_RAMP_STEP_S } from "../model.ts"
import { idleStreaks, waits } from "../schema.ts"
import { OperationCode, fail } from "./boundary.ts"
import type { ActorRef, RequestV1, RetainedResultV1, WaitDeadlineV1, WaitViewV1 } from "./boundary.ts"
import { eligibleReceipt } from "./notices.ts"
import { identity } from "./views.ts"

/**
 * Daemon-supplied execution context. Board never reads the host clock or /proc: the daemon samples
 * `bootId`/uptime/wall time and stamps the caller's socket ID plus the socket IDs live right now.
 */
export type WaitContext = { clock: { bootId: string; uptimeMs: number; wallMs: number }; socket: string; live: readonly string[] }
type WaitRow = typeof waits.$inferSelect
type OpenRequest = Extract<RequestV1, { op: "wait" }>
type FinishRequest = Extract<RequestV1, { op: "wait-finish" }>
type Effect = () => void

export function required(context: WaitContext | null): WaitContext {
  if (context === null) fail(OperationCode.InvalidRequest, "waits need a daemon connection")
  return context
}

/** Same boot: uptime decides (suspend counts, wall steps do not). After a reboot the wall deadline decides. */
function expired(row: Pick<WaitRow, "bootId" | "uptimeDeadlineMs" | "wallDeadlineMs">, { clock }: WaitContext): boolean {
  return row.bootId === clock.bootId ? clock.uptimeMs >= row.uptimeDeadlineMs : clock.wallMs >= row.wallDeadlineMs
}

function deadline(context: WaitContext, durationMs: number): WaitDeadlineV1 {
  return { bootId: context.clock.bootId, uptimeMs: context.clock.uptimeMs + durationMs, wallMs: context.clock.wallMs + durationMs }
}

function view(tx: BoardTransaction, row: WaitRow): WaitViewV1 {
  return { actor: identity(tx, { sessionId: sessionOf(tx, row.actorId), teammateId: row.actorId }), waitId: row.id, state: row.state as WaitViewV1["state"],
    generation: row.generation, arrivalRequestId: row.arrivalRequestId, reason: row.reason }
}

function sessionOf(tx: BoardTransaction, teammateId: string): string {
  return tx.get<{ s: string }>(sql`select session_id as s from teammates where id=${teammateId}`)!.s
}

function owned(tx: BoardTransaction, actor: ActorRef, waitId: string): WaitRow {
  const row = tx.select().from(waits).where(eq(waits.id, waitId)).get()
  if (row?.actorId !== actor.teammateId) fail(OperationCode.WaitClosed, "unknown wait")
  return row
}

/**
 * Two-party mutual-wait rule: some audience member holds a live, unexpired thread wait whose original
 * audience includes `actor`. Disconnected, expired and closed claims carry no refusal authority.
 */
function mutual(tx: BoardTransaction, actor: string, audience: readonly string[], context: WaitContext, except: string | null): boolean {
  const others = audience.filter((id) => id !== actor)
  if (others.length === 0) return false
  const rows = tx.all<Pick<WaitRow, "id" | "bootId" | "uptimeDeadlineMs" | "wallDeadlineMs" | "claim">>(sql`select id, boot_id as bootId, uptime_deadline_ms as uptimeDeadlineMs, wall_deadline_ms as wallDeadlineMs, claim
    from waits where state='active' and kind='thread' and actor_id in (select value from json_each(${JSON.stringify(others)}))
    and exists (select 1 from json_each(waits.audience) where value=${actor})`)
  return rows.some((row) => row.id !== except && covers(row, context))
}

/** The one live-wait rule for refusal and notice suppression: claimed by a live socket and not expired. */
export function covers(row: Pick<WaitRow, "bootId" | "uptimeDeadlineMs" | "wallDeadlineMs" | "claim">, context: WaitContext): boolean {
  return row.claim !== null && context.live.includes(row.claim) && !expired(row, context)
}

function eligibleUnread(tx: BoardTransaction, actor: string, now: string): number {
  return tx.get<{ n: number }>(sql`select count(*) as n from receipts r join messages m on m.id=r.message_id
    where ${eligibleReceipt(actor, now)}`)?.n ?? 0
}

/** A streak older than the configured maximum is a new idle period: effective zero, stored count kept. */
function effectiveStreak(tx: BoardTransaction, actor: string, maxSeconds: number, { clock }: WaitContext): number {
  const row = tx.select().from(idleStreaks).where(eq(idleStreaks.teammateId, actor)).get()
  if (row === undefined) return 0
  const age = row.bootId === clock.bootId ? clock.uptimeMs - row.uptimeMs : clock.wallMs - row.wallMs
  return age > maxSeconds * 1000 ? 0 : row.count
}

function bumpStreak(tx: BoardTransaction, actor: string, { clock }: WaitContext): void {
  const stamp = { bootId: clock.bootId, uptimeMs: clock.uptimeMs, wallMs: clock.wallMs }
  tx.insert(idleStreaks).values({ teammateId: actor, count: 1, ...stamp })
    .onConflictDoUpdate({ target: idleStreaks.teammateId, set: { count: sql`${idleStreaks.count} + 1`, ...stamp } }).run()
}

function resetStreak(tx: BoardTransaction, actor: string): void {
  tx.delete(idleStreaks).where(eq(idleStreaks.teammateId, actor)).run()
}

function unusedWaitId(tx: BoardTransaction, waitId: string): void {
  if (tx.select({ id: waits.id }).from(waits).where(eq(waits.id, waitId)).get() !== undefined) fail(OperationCode.InvalidRequest, "wait ID already used")
}

/** Open a read-wait: select ramp or explicit duration and check the idle cap against current unread mail, once. */
export function openWait(tx: BoardTransaction, request: OpenRequest, now: string, context: WaitContext): { result: RetainedResultV1; after: Effect | null } {
  const { input } = request
  unusedWaitId(tx, input.waitId)
  const actor = identity(tx, input.actor)
  const streak = effectiveStreak(tx, actor.teammateId, input.policy.maxSeconds, context)
  const explicit = input.timeoutSeconds !== null
  const durationMs = (input.timeoutSeconds ?? Math.min(input.policy.seconds + WAIT_RAMP_STEP_S * streak, input.policy.maxSeconds)) * 1000
  const data = { actor, waitId: input.waitId, policy: explicit ? "explicit" as const : "default" as const, durationMs, emptyStreak: streak }
  if (!explicit && input.policy.maxIdle > 0 && streak >= input.policy.maxIdle && eligibleUnread(tx, actor.teammateId, now) === 0) {
    return { result: { resultVersion: 1, op: "wait", kind: "snapshot", data: { ...data, outcome: "idle-exit", deadline: null } }, after: null }
  }
  const until = deadline(context, durationMs)
  const after = (): void => {
    tx.insert(waits).values({ id: input.waitId, actorId: actor.teammateId, kind: "any", threadId: null, openedBy: request.requestId, audience: "[]",
      policy: data.policy, durationMs, bootId: until.bootId, uptimeDeadlineMs: until.uptimeMs, wallDeadlineMs: until.wallMs,
      claim: context.socket, generation: 0, state: "active", reason: null, arrivalRequestId: null }).run()
  }
  return { result: { resultVersion: 1, op: "wait", kind: "snapshot", data: { ...data, outcome: "waiting", deadline: until } }, after }
}

/** Send-with-wait admission, inside the send transaction and before the message exists. */
export function admitSendWait(tx: BoardTransaction, actor: string, targets: readonly string[], waitId: string, context: WaitContext): void {
  unusedWaitId(tx, waitId)
  if (mutual(tx, actor, targets, context, null)) fail(OperationCode.MutualWait, "a recipient is waiting on you; answer first")
}

/** The thread wait row, written after the send's retained result so its keys exist. */
export function sendWait(tx: BoardTransaction, request: { requestId: string; actor: string; audience: string[]; threadId: string; waitId: string; seconds: number }, context: WaitContext): { wait: { waitId: string; durationMs: number; deadline: WaitDeadlineV1 }; after: Effect } {
  const durationMs = request.seconds * 1000
  const until = deadline(context, durationMs)
  return {
    wait: { waitId: request.waitId, durationMs, deadline: until },
    after: () => {
      tx.insert(waits).values({ id: request.waitId, actorId: request.actor, kind: "thread", threadId: request.threadId, openedBy: request.requestId,
        audience: JSON.stringify(request.audience), policy: "send", durationMs, bootId: until.bootId, uptimeDeadlineMs: until.uptimeMs,
        wallDeadlineMs: until.wallMs, claim: context.socket, generation: 0, state: "active", reason: null, arrivalRequestId: null }).run()
    },
  }
}

/**
 * Claim continuation for this socket. Same socket: idempotent. A live foreign socket: CLAIM_CONFLICT.
 * Reclaim bumps the generation and rechecks mutual refusal against the original audience.
 */
export function claimWait(tx: BoardTransaction, actor: ActorRef, waitId: string, context: WaitContext): WaitViewV1 {
  const row = owned(tx, actor, waitId)
  if (row.state !== "active" || row.claim === context.socket) return view(tx, row)
  if (row.claim !== null && context.live.includes(row.claim)) fail(OperationCode.ClaimConflict)
  const audience = JSON.parse(row.audience) as string[]
  const next = row.kind === "thread" && mutual(tx, row.actorId, audience, context, row.id)
    ? { state: "interrupted", reason: OperationCode.MutualWait, claim: null, generation: row.generation }
    : { claim: context.socket, generation: row.generation + 1 }
  tx.update(waits).set(next).where(eq(waits.id, row.id)).run()
  return view(tx, { ...row, ...next })
}

/** A linked consuming read: only the live claimant of an open, unexpired wait may consume. Returns the thread filter. */
export function admitRead(tx: BoardTransaction, actor: ActorRef, waitId: string, context: WaitContext): string | null {
  const row = owned(tx, actor, waitId)
  if (row.state !== "active" || row.claim !== context.socket || expired(row, context)) fail(OperationCode.WaitClosed)
  return row.threadId
}

/** A nonempty linked read ends its wait as arrived; an any-mail arrival resets the idle streak. */
export function arrived(tx: BoardTransaction, waitId: string, readRequestId: string): void {
  const row = tx.select().from(waits).where(eq(waits.id, waitId)).get()!
  tx.update(waits).set({ state: "arrived", arrivalRequestId: readRequestId, claim: null }).where(eq(waits.id, waitId)).run()
  if (row.kind === "any") resetStreak(tx, row.actorId)
}

/**
 * The single active-to-terminal transition. A timeout before the deadline is refused; an earlier
 * arrival wins and is returned. Only a read-wait timeout extends the idle streak; interruption resets it.
 */
export function finishWait(tx: BoardTransaction, request: FinishRequest, context: WaitContext): WaitViewV1 {
  const { input } = request
  const row = owned(tx, input.actor, input.waitId)
  if (row.state !== "active") return view(tx, row)
  if (row.claim !== null && row.claim !== context.socket && context.live.includes(row.claim)) fail(OperationCode.ClaimConflict)
  if (input.outcome === "timed-out" && !expired(row, context)) fail(OperationCode.WaitActive)
  tx.update(waits).set({ state: input.outcome, claim: null }).where(and(eq(waits.id, row.id), eq(waits.state, "active"))).run()
  if (row.kind === "any") {
    if (input.outcome === "timed-out") bumpStreak(tx, row.actorId, context)
    else resetStreak(tx, row.actorId)
  }
  return view(tx, { ...row, state: input.outcome, claim: null })
}

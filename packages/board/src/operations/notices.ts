import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { waits } from "../schema.ts"
import { BULK_LIMIT, OperationCode, array, choice, fail, messageId, parseObject, sequence, unique, uuid } from "./boundary.ts"
import type { IdentityViewV1, MessageViewV1 } from "./boundary.ts"
import { identityView } from "./results.ts"
import { covers } from "./waits.ts"
import type { WaitContext } from "./waits.ts"
import { identity, messageView } from "./views.ts"

const NOTICE_BINDING_LIMIT = 16
const NOTICE_THREAD_LIMIT = 100

export type NoticesInput = { bindings: string[]; max: number }
type ThreadNotice = { threadId: string; unread: number; firstMessageId: string }
export type BindingNotice =
  | { bindingId: string; state: "stale" }
  /**
   * `urgent`: eligible urgent messages (mid-turn hooks show mail only then); `waking`: eligible urgent or reply-needed
   * messages (a turn-end hook continues a turn only for them, never for FYI mail alone).
   */
  | { bindingId: string; state: "active"; actor: IdentityViewV1; eligible: number; urgent: number; waking: number; suppressed: number; threads: ThreadNotice[]; remainingThreads: number }
export type NoticesData = { bindings: BindingNotice[] }

/**
 * The one unread-eligibility rule shared by notices, consuming reads and wait admission: the recipient's
 * receipt is unread and its message is not expired at `now`. Aliases: `r` receipts, `m` messages.
 */
export function eligibleReceipt(recipientId: string | SQL, now: string): SQL {
  return sql`r.recipient_id=${recipientId} and r.state='unread' and (m.expires_at is null or m.expires_at>${now})`
}

export function parseNotices(value: unknown): NoticesInput {
  const i = parseObject(value, ["bindings", "max"])
  const bindings = unique(array(i["bindings"], uuid), (id) => id)
  if (bindings.length === 0 || bindings.length > NOTICE_BINDING_LIMIT) fail(OperationCode.InvalidRequest, "notice binding count")
  return { bindings, max: sequence(i["max"], 1, NOTICE_THREAD_LIMIT) }
}

/** Closed decoding: one entry per requested binding, in order; counts and thread pages agree. */
export function decodeNotices(value: unknown, input: NoticesInput): NoticesData {
  const d = parseObject(value, ["bindings"])
  const bindings = array(d["bindings"], (item): BindingNotice => {
    const o = item as Record<string, unknown> | null
    if (o?.["state"] === "stale") {
      const s = parseObject(item, ["bindingId", "state"])
      return { bindingId: uuid(s["bindingId"]), state: "stale" }
    }
    const a = parseObject(item, ["bindingId", "state", "actor", "eligible", "urgent", "waking", "suppressed", "threads", "remainingThreads"])
    choice(a["state"], ["active"])
    const threads = unique(array(a["threads"], (t) => {
      const v = parseObject(t, ["threadId", "unread", "firstMessageId"])
      return { threadId: messageId(v["threadId"]), unread: sequence(v["unread"], 1), firstMessageId: messageId(v["firstMessageId"]) }
    }), (t) => t.threadId)
    const notice = { bindingId: uuid(a["bindingId"]), state: "active" as const, actor: identityView(a["actor"]), eligible: sequence(a["eligible"]),
      urgent: sequence(a["urgent"]), waking: sequence(a["waking"]), suppressed: sequence(a["suppressed"]), threads, remainingThreads: sequence(a["remainingThreads"]) }
    const shown = threads.reduce((sum, t) => sum + t.unread, 0)
    if (threads.length > input.max || shown > notice.eligible || notice.urgent > notice.waking || notice.waking > notice.eligible || (notice.remainingThreads > 0) !== (shown < notice.eligible)
      || threads.length === 0 && notice.eligible > 0) fail(OperationCode.InvalidRequest, "inconsistent notice counts")
    return notice
  })
  if (bindings.length !== input.bindings.length || bindings.some((b, n) => b.bindingId !== input.bindings[n])) {
    fail(OperationCode.InvalidRequest, "notice bindings differ from query")
  }
  return { bindings }
}

/** Messages (alias `m`) a live, unexpired wait of `actor` can return: any-mail covers all, a thread wait its thread. */
function coverage(tx: BoardTransaction, actor: string, context: WaitContext): SQL {
  const live = tx.select().from(waits).where(sql`${waits.actorId}=${actor} and ${waits.state}='active'`).all()
    .filter((row) => covers(row, context))
  return live.some((row) => row.kind === "any") ? sql`1`
    : live.length === 0 ? sql`0` : sql`m.thread_id in (select value from json_each(${JSON.stringify(live.map((row) => row.threadId))}))`
}

/**
 * Receipt-neutral lookup in the caller's read transaction. Scope (recipient, expiry, live-wait cover)
 * applies before `max`; omitted threads are counted, so a partial page is never complete.
 * ponytail: `context.live` is sampled at dispatch; a socket closing before this read can suppress once.
 * The next lookup rescans; exact withdrawal timing needs the FND-133 lifecycle-revision retry.
 */
export function notices(tx: BoardTransaction, input: NoticesInput, now: string, context: WaitContext): NoticesData {
  return { bindings: input.bindings.map((bindingId): BindingNotice => {
    const bound = tx.get<{ teammate_id: string; session_id: string }>(sql`select b.teammate_id, t.session_id from runtime_bindings b
      join teammates t on t.id=b.teammate_id where b.id=${bindingId} and b.active=1`)
    if (bound === undefined) return { bindingId, state: "stale" }
    const actor = identity(tx, { sessionId: bound.session_id, teammateId: bound.teammate_id })
    const covered = coverage(tx, actor.teammateId, context)
    const source = sql`from receipts r join messages m on m.id=r.message_id where ${eligibleReceipt(actor.teammateId, now)}`
    const totals = tx.get<{ all: number; hidden: number | null; urgent: number | null; waking: number | null }>(sql`select count(*) as "all",
      sum(${covered}) as hidden, sum(m.priority='urgent' and not (${covered})) as urgent,
      sum((m.priority='urgent' or m.reply_expected=1) and not (${covered})) as waking ${source}`)!
    const suppressed = totals.hidden ?? 0
    const groups = tx.all<{ thread_id: string; unread: number; first: string }>(sql`with e as (select m.id, m.thread_id,
        row_number() over (order by m.created_at, coalesce(r.mailbox_seq,0), m.id) as n ${source} and not (${covered}))
      select thread_id, count(*) as unread, (select id from e f where f.thread_id=e.thread_id order by n limit 1) as first
      from e group by thread_id order by min(n)`)
    const threads = groups.slice(0, input.max).map((g) => ({ threadId: g.thread_id, unread: g.unread, firstMessageId: g.first }))
    return { bindingId, state: "active", actor, eligible: totals.all - suppressed, urgent: totals.urgent ?? 0, waking: totals.waking ?? 0, suppressed, threads, remainingThreads: groups.length - threads.length }
  }) }
}

export const DELIVERY_RECIPIENT_LIMIT = 4
const DELIVERY_REF_LIMIT = 100
const RETRY_BASE_MS = 100
const RETRY_CAP_MS = 2000

/**
 * Quiet window for normal reply-needed mail: due `quietMs` after the recipient's newest pending one, at most `maxMs`
 * after its first. Urgent mail is due at once; FYI (`--no-reply`) mail is never due by itself and rides along.
 */
export type QuietWindow = { quietMs: number; maxMs: number }
export type DeliveryJob =
  /** `panes`: tmux delivery is on; `wake`: chats with a stored route are woken (REQ-34, REQ-40). */
  | { op: "claim"; window: QuietWindow; recipients: number; panes: boolean; wake: boolean }
  /** Recheck a claimed attempt against `targetBindingId` before wake or paste: drop terminal rows, release wait-covered rows without retry penalty, rebuild eligible summary and fresh route. */
  | { op: "recheck"; token: string; bindingId: string; targetBindingId?: string }
  /** `read`: the accepted wake carried the bodies, so its receipts become read, not only notified. */
  | { op: "finish"; token: string; bindingId: string; targetBindingId?: string; accepted: string[]; rest: "retry" | "drop"; read?: boolean }
  /**
   * The daemon verified this seat is gone: a closed pane or ended server (`tmux`), or an agy chat whose process
   * released its presence lock (`antigravity`). Its binding ends, mail stays.
   */
  | { op: "release"; kind: "tmux" | "antigravity"; descriptor: string }
  | { op: "reset" }
  /** Active tmux seats and agy chats with their teammate names, for the daemon's closed-seat sweep. */
  | { op: "seats" }
/** A routed chat binding: its kind, chat ID and stored route address (REQ-37). */
type DeliveryWake = { kind: string; chat: string; route: string }
/** `messages`: the claimed mail in full, only for a chat wake (the stored turn carries the bodies). */
type RecheckedAttempt = { refs: string[]; senders: { name: string; count: number }[]; unreadTotal: number; urgent: boolean; wake: DeliveryWake | null; messages: MessageViewV1[] }
/**
 * One claimed attempt: the chat to wake and/or the exact pane seat, referenced message IDs and the summary.
 * `bindingId` is the chat binding when `wake` is set, else the pane binding; `paneBindingId` always carries the pane binding when present.
 */
export type DeliveryAttempt = {
  token: string; bindingId: string; paneBindingId: string | null; descriptor: string | null; wake: DeliveryWake | null; recipientId: string; recipient: string; urgent: boolean
  refs: string[]; senders: { name: string; count: number }[]; unreadTotal: number
}
export type DeliveryResult =
  | { op: "claim"; attempts: DeliveryAttempt[]; nextMs: number | null }
  | { op: "recheck"; attempt: RecheckedAttempt | null }
  | { op: "finish"; completed: number; retried: number; dropped: number }
  | { op: "release"; released: number }
  | { op: "reset"; cleared: number }
  | { op: "seats"; seats: { name: string; kind: "tmux" | "antigravity"; descriptor: string }[] }

/**
 * The batch a new normal receipt joins: the recipient's earliest pending normal batch, else `nowMs`.
 * Callers capture it before a replacement supersedes the older receipt.
 */
export function deliveryBatch(tx: BoardTransaction, recipientId: string, nowMs: number): number {
  return tx.get<{ b: number | null }>(sql`select min(d.batch_ms) as b from deliveries d join receipts r
    on r.message_id=d.message_id and r.recipient_id=d.recipient_id where d.recipient_id=${recipientId}
    and d.priority='normal' and r.state='unread'`)?.b ?? nowMs
}

/**
 * Writer-owned active-delivery work (FND-150). Original batch times never change; retries only move
 * `retry_ms`. Completion matches the exact token and current binding, so a late or replaced attempt
 * cannot clear newer work. External acceptance and this commit are not atomic: a crash between them
 * repeats one notice per accepted reference.
 */
export function delivery(tx: BoardTransaction, job: DeliveryJob, context: WaitContext): { result: DeliveryResult; changed: boolean } {
  const nowMs = context.clock.wallMs
  const now = new Date(nowMs).toISOString()
  switch (job.op) {
    case "reset": {
      const cleared = tx.all(sql`update deliveries set token=null, binding_id=null where token is not null returning 1`).length
      return { result: { op: "reset", cleared }, changed: cleared > 0 }
    }
    case "recheck": return recheck(tx, job, context, now)
    case "finish": return finish(tx, job, now, nowMs)
    case "release": {
      const released = tx.all(sql`update runtime_bindings set active=0 where active=1 and kind=${job.kind} and descriptor=${job.descriptor} returning 1`).length
      return { result: { op: "release", released }, changed: released > 0 }
    }
    case "claim": return claim(tx, job, context, now, nowMs)
    case "seats": return { result: { op: "seats", seats: tx.all<{ name: string; kind: "tmux" | "antigravity"; descriptor: string }>(sql`select t.name,
      b.kind, b.descriptor from runtime_bindings b join teammates t on t.id=b.teammate_id where b.active=1 and b.kind in ('tmux','antigravity')`) }, changed: false }
  }
}

/** Writer settlement: at most BULK_LIMIT overdue unread receipts become `superseded` per call. */
export function settleExpired(tx: BoardTransaction, now: string): number {
  return tx.all(sql`update receipts set state='superseded', superseded_at=${now} where rowid in (select r.rowid
    from receipts r join messages m on m.id=r.message_id where r.state='unread' and m.expires_at <= ${now}
    order by m.expires_at, m.store_seq, r.recipient_id limit ${BULK_LIMIT}) returning 1`).length
}

function claim(tx: BoardTransaction, job: Extract<DeliveryJob, { op: "claim" }>, context: WaitContext, now: string, nowMs: number): { result: DeliveryResult; changed: boolean } {
  // Each claim settles one bounded expiry batch first; a full batch asks for an immediate next claim.
  const settled = settleExpired(tx, now)
  const later = tx.get<{ at: string | null }>(sql`select min(m.expires_at) as at from receipts r
    join messages m on m.id=r.message_id where r.state='unread' and m.expires_at > ${now}`)?.at ?? null
  const expiry = settled === BULK_LIMIT ? nowMs : later === null ? null : Date.parse(later)
  // Work for receipts that left `unread` is obsolete.
  const removed = tx.all(sql`delete from deliveries where token is null and not exists (select 1 from receipts r
    where r.message_id=deliveries.message_id and r.recipient_id=deliveries.recipient_id and r.state='unread') returning 1`).length
  const busy = tx.get<{ n: number }>(sql`select count(distinct recipient_id) as n from deliveries where token is not null`)?.n ?? 0
  let free = Math.min(job.recipients, DELIVERY_RECIPIENT_LIMIT) - busy
  // REQ-32: at most one active pane and one active chat binding per teammate, so each join adds at most one row.
  const candidates = tx.all<{ recipient_id: string; name: string; pane_id: string | null; descriptor: string | null
    chat_id: string | null; kind: string | null; chat: string | null; route: string | null }>(sql`select distinct d.recipient_id, t.name,
    p.id as pane_id, p.descriptor, c.id as chat_id, c.kind, c.descriptor as chat, c.route
    from deliveries d join teammates t on t.id=d.recipient_id
    left join runtime_bindings p on p.teammate_id=d.recipient_id and p.active=1 and p.kind='tmux' and ${job.panes ? 1 : 0}=1
    left join runtime_bindings c on c.teammate_id=d.recipient_id and c.active=1 and c.kind<>'tmux' and c.route is not null and ${job.wake ? 1 : 0}=1
    where (p.id is not null or c.id is not null)
    and d.recipient_id not in (select recipient_id from deliveries where token is not null)`)
  const attempts: DeliveryAttempt[] = []
  let nextMs: number | null = expiry
  for (const c of candidates) {
    const rows = tx.all<{ id: string; urgent: number; reply: number; sender: string; enqueued: string; retry: number; covered: number }>(sql`select m.id,
      d.priority='urgent' as urgent, m.reply_expected as reply, s.name as sender, r.enqueued_at as enqueued, coalesce(d.retry_ms, 0) as retry,
      ${coverage(tx, c.recipient_id, context)} as covered
      from deliveries d join receipts r on r.message_id=d.message_id and r.recipient_id=d.recipient_id
      join messages m on m.id=d.message_id join teammates s on s.id=m.sender_id
      where d.recipient_id=${c.recipient_id} and ${eligibleReceipt(c.recipient_id, now)}
      order by d.priority='urgent' desc, m.created_at, m.id`)
    // Covered work keeps its times. Wait expiry has no event, so due covered work rechecks each second.
    const open = rows.filter((row) => row.covered === 0)
    const normal = open.filter((row) => row.urgent === 0 && row.reply === 1).map((row) => Date.parse(row.enqueued))
    const quietAt = normal.length === 0 ? null : Math.min(Math.max(...normal) + job.window.quietMs, Math.min(...normal) + job.window.maxMs)
    // Only urgent or reply-needed mail wakes; FYI mail rides along with whatever wakes next.
    const triggers = open.map((row) => row.urgent === 1 ? row.retry : row.reply === 1 ? Math.max(quietAt!, row.retry) : null)
      .filter((at) => at !== null)
    const wakes = triggers.some((at) => at <= nowMs)
    for (const at of [...triggers.filter((at) => at > nowMs), ...open.filter((row) => wakes && row.retry > nowMs).map((row) => row.retry),
      ...rows.some((row) => row.covered === 1 && (row.urgent === 1 || row.reply === 1)) ? [nowMs + 1000] : []]) nextMs = Math.min(nextMs ?? at, at)
    const due = wakes ? open.filter((row) => row.retry <= nowMs).slice(0, DELIVERY_REF_LIMIT) : []
    // Full capacity: the next finished attempt claims again.
    if (due.length === 0 || free <= 0) continue
    free--
    const token = randomUUID()
    const bindingId = (c.chat_id ?? c.pane_id)!
    tx.run(sql`update deliveries set token=${token}, binding_id=${bindingId} where recipient_id=${c.recipient_id}
      and message_id in (select value from json_each(${JSON.stringify(due.map((row) => row.id))}))`)
    const wake = c.chat_id === null ? null : { kind: c.kind!, chat: c.chat!, route: c.route! }
    attempts.push({ token, bindingId, paneBindingId: c.pane_id, descriptor: c.descriptor, wake, recipientId: c.recipient_id, recipient: c.name, ...attemptSummary(tx, c.recipient_id, due, now) })
  }
  return { result: { op: "claim", attempts, nextMs }, changed: settled > 0 || removed > 0 || attempts.length > 0 }
}

function attemptSummary(tx: BoardTransaction, recipientId: string, rows: { id: string; urgent: number; sender: string }[], now: string): Omit<RecheckedAttempt, "wake" | "messages"> {
  const senders = new Map<string, number>()
  for (const row of rows) senders.set(row.sender, (senders.get(row.sender) ?? 0) + 1)
  const unreadTotal = tx.get<{ n: number }>(sql`select count(*) as n from receipts r join messages m on m.id=r.message_id
    where ${eligibleReceipt(recipientId, now)}`)?.n ?? 0
  return { urgent: rows.some((row) => row.urgent === 1), refs: rows.map((row) => row.id),
    senders: [...senders].map(([name, count]) => ({ name, count })), unreadTotal }
}

/**
 * Three-way pre-send recheck (DEC-171): verify the exact target binding still belongs to the claimed recipient
 * (returning fresh route data for native wakes), drop terminal delivery rows (read, cancelled, superseded or
 * expired), release wait-covered rows without touching retry counters or times, and rebuild the eligible summary.
 */
function recheck(tx: BoardTransaction, job: Extract<DeliveryJob, { op: "recheck" }>, context: WaitContext, now: string): { result: DeliveryResult; changed: boolean } {
  const targetId = job.targetBindingId ?? job.bindingId
  const bound = tx.get<{ teammate_id: string; kind: string; descriptor: string; route: string | null }>(
    sql`select teammate_id, kind, descriptor, route from runtime_bindings where id=${targetId} and active=1`)
  const validTarget = bound !== undefined && (bound.kind === "tmux" || bound.route !== null)
  const rows = tx.all<{ id: string; recipient_id: string; urgent: number; sender: string; eligible: number; covered: number }>(sql`select
    d.message_id as id, d.recipient_id, d.priority='urgent' as urgent, s.name as sender,
    (r.state='unread' and (m.expires_at is null or m.expires_at>${now})) as eligible,
    ${!validTarget ? sql`1` : coverage(tx, bound.teammate_id, context)} as covered
    from deliveries d join receipts r on r.message_id=d.message_id and r.recipient_id=d.recipient_id
    join messages m on m.id=d.message_id join teammates s on s.id=m.sender_id
    where d.token=${job.token} and d.binding_id=${job.bindingId}
    order by d.priority='urgent' desc, m.created_at, m.id`)
  if (rows.length === 0) return { result: { op: "recheck", attempt: null }, changed: false }
  const kept: typeof rows = []
  let changed = false
  for (const row of rows) {
    const key = sql`message_id=${row.id} and recipient_id=${row.recipient_id}`
    if (row.eligible !== 1) {
      tx.run(sql`delete from deliveries where ${key}`)
      changed = true
    } else if (!validTarget || row.recipient_id !== bound.teammate_id || row.covered === 1) {
      tx.run(sql`update deliveries set token=null, binding_id=null where ${key}`)
      changed = true
    } else {
      kept.push(row)
    }
  }
  if (kept.length === 0 || !validTarget) return { result: { op: "recheck", attempt: null }, changed }
  const wake = bound.kind === "tmux" ? null : { kind: bound.kind, chat: bound.descriptor, route: bound.route! }
  const messages = wake === null ? [] : kept.map((row) => messageView(tx, row.id))
  return { result: { op: "recheck", attempt: { ...attemptSummary(tx, bound.teammate_id, kept, now), wake, messages } }, changed }
}

function finish(tx: BoardTransaction, job: Extract<DeliveryJob, { op: "finish" }>, now: string, nowMs: number): { result: DeliveryResult; changed: boolean } {
  const rows = tx.all<{ message_id: string; recipient_id: string; attempts: number }>(sql`select message_id, recipient_id, attempts
    from deliveries where token=${job.token} and binding_id=${job.bindingId}`)
  // A token with no rows is a stale attempt: it changes nothing.
  if (rows.length === 0) return { result: { op: "finish", completed: 0, retried: 0, dropped: 0 }, changed: false }
  const claimed = new Set(rows.map((row) => row.message_id))
  if (job.accepted.some((id) => !claimed.has(id))) fail(OperationCode.InvalidRequest, "accepted reference was not claimed by this attempt")
  // A replaced binding cannot complete receipts: its accepted work retries for the current seat.
  const targetId = job.targetBindingId ?? job.bindingId
  const current = tx.get(sql`select 1 from runtime_bindings where id=${targetId} and active=1`) !== undefined
  const accepted = new Set(current ? job.accepted : [])
  let completed = 0
  let retried = 0
  let dropped = 0
  for (const row of rows) {
    const key = sql`message_id=${row.message_id} and recipient_id=${row.recipient_id}`
    if (accepted.has(row.message_id)) {
      completed++
      tx.run(sql`update receipts set notified_at=${now}${job.read === true ? sql`, state='read', read_at=${now}` : sql``} where ${key}
        and state='unread' and exists (select 1 from messages m where m.id=receipts.message_id and (m.expires_at is null or m.expires_at>${now}))`)
      tx.run(sql`delete from deliveries where ${key}`)
    } else if (job.rest === "drop" && current) {
      dropped++
      tx.run(sql`delete from deliveries where ${key}`)
    } else {
      retried++
      const retry = nowMs + Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_CAP_MS)
      tx.run(sql`update deliveries set token=null, binding_id=null, attempts=attempts+1, retry_ms=${retry} where ${key}`)
    }
  }
  return { result: { op: "finish", completed, retried, dropped }, changed: true }
}

import { sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { waits } from "../schema.ts"
import { OperationCode, array, choice, fail, messageId, parseObject, sequence, unique, uuid } from "./boundary.ts"
import type { IdentityViewV1 } from "./boundary.ts"
import { identityView } from "./results.ts"
import { covers } from "./waits.ts"
import type { WaitContext } from "./waits.ts"
import { identity } from "./views.ts"

export const NOTICE_BINDING_LIMIT = 16
export const NOTICE_THREAD_LIMIT = 100

export type NoticesInput = { bindings: string[]; max: number }
type ThreadNotice = { threadId: string; unread: number; firstMessageId: string }
export type BindingNotice =
  | { bindingId: string; state: "stale" }
  | { bindingId: string; state: "active"; actor: IdentityViewV1; eligible: number; suppressed: number; threads: ThreadNotice[]; remainingThreads: number }
export type NoticesData = { bindings: BindingNotice[] }

/**
 * The one unread-eligibility rule shared by notices, consuming reads and wait admission: the recipient's
 * receipt is unread and its message is not expired at `now`. Aliases: `r` receipts, `m` messages.
 */
export function eligibleReceipt(recipientId: string, now: string): SQL {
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
    const a = parseObject(item, ["bindingId", "state", "actor", "eligible", "suppressed", "threads", "remainingThreads"])
    choice(a["state"], ["active"])
    const threads = unique(array(a["threads"], (t) => {
      const v = parseObject(t, ["threadId", "unread", "firstMessageId"])
      return { threadId: messageId(v["threadId"]), unread: sequence(v["unread"], 1), firstMessageId: messageId(v["firstMessageId"]) }
    }), (t) => t.threadId)
    const notice = { bindingId: uuid(a["bindingId"]), state: "active" as const, actor: identityView(a["actor"]), eligible: sequence(a["eligible"]),
      suppressed: sequence(a["suppressed"]), threads, remainingThreads: sequence(a["remainingThreads"]) }
    const shown = threads.reduce((sum, t) => sum + t.unread, 0)
    if (threads.length > input.max || shown > notice.eligible || (notice.remainingThreads > 0) !== (shown < notice.eligible)
      || threads.length === 0 && notice.eligible > 0) fail(OperationCode.InvalidRequest, "inconsistent notice counts")
    return notice
  })
  if (bindings.length !== input.bindings.length || bindings.some((b, n) => b.bindingId !== input.bindings[n])) {
    fail(OperationCode.InvalidRequest, "notice bindings differ from query")
  }
  return { bindings }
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
    const live = tx.select().from(waits).where(sql`${waits.actorId}=${actor.teammateId} and ${waits.state}='active'`).all()
      .filter((row) => covers(row, context))
    const covered = live.some((row) => row.kind === "any") ? sql`1`
      : live.length === 0 ? sql`0` : sql`m.thread_id in (select value from json_each(${JSON.stringify(live.map((row) => row.threadId))}))`
    const source = sql`from receipts r join messages m on m.id=r.message_id where ${eligibleReceipt(actor.teammateId, now)}`
    const totals = tx.get<{ all: number; hidden: number | null }>(sql`select count(*) as "all", sum(${covered}) as hidden ${source}`)!
    const suppressed = totals.hidden ?? 0
    const groups = tx.all<{ thread_id: string; unread: number; first: string }>(sql`with e as (select m.id, m.thread_id,
        row_number() over (order by m.created_at, coalesce(r.mailbox_seq,0), m.id) as n ${source} and not (${covered}))
      select thread_id, count(*) as unread, (select id from e f where f.thread_id=e.thread_id order by n limit 1) as first
      from e group by thread_id order by min(n)`)
    const threads = groups.slice(0, input.max).map((g) => ({ threadId: g.thread_id, unread: g.unread, firstMessageId: g.first }))
    return { bindingId, state: "active", actor, eligible: totals.all - suppressed, suppressed, threads, remainingThreads: groups.length - threads.length }
  }) }
}

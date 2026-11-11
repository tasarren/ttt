import { eq, sql } from "drizzle-orm"

import type { BoardTransaction } from "../database.ts"
import { ThreadState, threads } from "../schema.ts"
import { OperationCode, array, boolean, choice, fail, messageId, nullable, parseObject, sequence, stamp, text, unique, uuid } from "./boundary.ts"
import type { ActorRef, IdentityViewV1, ThreadSummaryV1 } from "./boundary.ts"
import { identityView } from "./results.ts"
import { identity, messageView } from "./views.ts"

/** Thread list filters; `stale` means an open thread whose latest message is older than the setting. */
export const ThreadFilterState = { Open: "open", Closed: "closed", Stale: "stale" } as const
export type ThreadFilterState = (typeof ThreadFilterState)[keyof typeof ThreadFilterState]

export type ThreadListInput = {
  actorId: string
  session: string
  state: ThreadFilterState | null
  participant: string | null
  poster: string | null
  max: number
  staleMinutes: number
}

export type ThreadListItemV1 = {
  threadId: string
  creatorSessionId: string | null
  subject: string | null
  state: "open" | "closed"
  closedAt: string | null
  closedBy: IdentityViewV1 | null
  rootSender: IdentityViewV1 | null
  participants: IdentityViewV1[]
  participantsTruncated: boolean
  lastActivityAt: string
  messages: number
  unread: number
  stale: boolean
  /** First body line of an untitled root; display only, never stored. */
  fallback: string | null
  fallbackTruncated: boolean
}

export type ThreadsDataV1 = { session: string; threads: ThreadListItemV1[]; remaining: number; total: number }

/** Bounded participant footer: one thread can have an audience too large for a whole list result. */
const PARTICIPANT_LIMIT = 100

type ThreadRow = {
  id: string; creator_session_id: string | null; subject: string | null; state: string
  closed_at: string | null; closed_by: string | null; root_sender_id: string | null
  created_at: string; last_activity_at: string; message_count: number
}

export function identityById(tx: BoardTransaction, id: string): IdentityViewV1 {
  const row = tx.get<{ session_id: string; id: string; session: string; teammate: string }>(sql`select t.session_id, t.id, s.name as session, t.name as teammate
    from teammates t join sessions s on s.id = t.session_id where t.id = ${id}`)
  if (row === undefined) fail(OperationCode.IncompatibleResult, "missing teammate")
  return { sessionId: row.session_id, teammateId: row.id, session: row.session, teammate: row.teammate }
}

/** The stored thread header, with identities resolved. A thread ID is a root message ID. */
export function readThread(tx: BoardTransaction, id: string): ThreadSummaryV1 {
  const row = tx.select().from(threads).where(eq(threads.id, id)).get()
  if (row === undefined) fail(OperationCode.UnknownMessage)
  return {
    threadId: row.id,
    creatorSessionId: row.creatorSessionId,
    subject: row.subject,
    state: choice(row.state, Object.values(ThreadState)),
    closedAt: row.closedAt,
    closedBy: row.closedBy === null ? null : identityById(tx, row.closedBy),
    rootSender: row.rootSenderId === null ? null : identityById(tx, row.rootSenderId),
  }
}

/** Participation is derived: a sender or recipient of any committed message in the thread. */
export function isParticipant(tx: BoardTransaction, threadId: string, teammateId: string): boolean {
  return tx.get(sql`select 1 from messages m where m.thread_id = ${threadId}
    and (m.sender_id = ${teammateId} or exists (select 1 from message_recipients a where a.message_id = m.id and a.teammate_id = ${teammateId}))
    limit 1`) !== undefined
}

/** A refusal before registration, so an ordinary reply to a closed thread leaves no teammate behind. */
export function assertReplyThreadOpen(tx: BoardTransaction, inReplyTo: string): void {
  const row = tx.get<{ state: string }>(sql`select t.state from messages m join threads t on t.id = m.thread_id where m.id = ${inReplyTo}`)
  if (row === undefined) fail(OperationCode.UnknownMessage)
  if (row.state === ThreadState.Closed) fail(OperationCode.ThreadClosed)
}

/** `reply --reopen`: only a participant may reopen; an already-open thread needs no change. */
export function reopenForReply(tx: BoardTransaction, threadId: string, teammateId: string): boolean {
  const thread = readThread(tx, threadId)
  if (thread.state === ThreadState.Open) return false
  if (!isParticipant(tx, threadId, teammateId)) fail(OperationCode.NotParticipant)
  tx.update(threads).set({ state: ThreadState.Open, closedAt: null, closedBy: null }).where(eq(threads.id, threadId)).run()
  return true
}

/** Idempotent title/close/reopen by any participant; the single writer orders it against replies. */
export function updateThread(tx: BoardTransaction, input: { actor: ActorRef; threadId: string; action: "title" | "close" | "reopen"; title: string | null }, now: string): { thread: ThreadSummaryV1; changed: boolean } {
  const actor = identity(tx, input.actor)
  const found = readThread(tx, input.threadId)
  if (!isParticipant(tx, input.threadId, actor.teammateId)) fail(OperationCode.NotParticipant)
  let changed = false
  switch (input.action) {
    case "title":
      if (input.title === null) fail(OperationCode.InvalidRequest, "title is required")
      if (found.subject !== input.title) {
        tx.update(threads).set({ subject: input.title }).where(eq(threads.id, input.threadId)).run()
        changed = true
      }
      break
    case "close":
      if (found.state !== ThreadState.Closed) {
        tx.update(threads).set({ state: ThreadState.Closed, closedAt: stamp(now), closedBy: actor.teammateId }).where(eq(threads.id, input.threadId)).run()
        changed = true
      }
      break
    case "reopen":
      if (found.state !== ThreadState.Open) {
        tx.update(threads).set({ state: ThreadState.Open, closedAt: null, closedBy: null }).where(eq(threads.id, input.threadId)).run()
        changed = true
      }
      break
  }
  return { thread: readThread(tx, input.threadId), changed }
}

function teammateIdByName(tx: BoardTransaction, sessionId: string, name: string): string {
  const row = tx.get<{ id: string }>(sql`select id from teammates where session_id = ${sessionId} and name_key = ${name.toLowerCase()}`)
  if (row === undefined) fail(OperationCode.UnknownActor, `unknown teammate ${name}`)
  return row.id
}

function participantsOf(tx: BoardTransaction, threadId: string): { participants: IdentityViewV1[]; truncated: boolean } {
  const rows = tx.all<{ id: string }>(sql`select id from (select id, seq, pos, row_number() over (partition by id order by seq, pos) as occurrence from (
      select m.sender_id as id, m.store_seq as seq, -1 as pos from messages m where m.thread_id = ${threadId}
      union all select a.teammate_id as id, m.store_seq as seq, a.position as pos from messages m
      join message_recipients a on a.message_id = m.id where m.thread_id = ${threadId}))
    where occurrence = 1 order by seq, pos limit ${PARTICIPANT_LIMIT + 1}`)
  return { participants: rows.slice(0, PARTICIPANT_LIMIT).map((row) => identityById(tx, row.id)), truncated: rows.length > PARTICIPANT_LIMIT }
}

function fallbackOf(tx: BoardTransaction, threadId: string): { text: string | null; truncated: boolean } {
  const root = tx.get(sql`select 1 from messages where id = ${threadId}`)
  if (root === undefined) return { text: null, truncated: false }
  const header = messageView(tx, threadId, { header: true })
  return { text: header.preview, truncated: header.previewTruncated }
}

function unreadOf(tx: BoardTransaction, threadId: string, actorId: string, now: string): number {
  return sequence(tx.get<{ n: number }>(sql`select count(*) as n from receipts r join messages m on m.id = r.message_id
    where r.recipient_id = ${actorId} and r.state = 'unread' and m.thread_id = ${threadId}
    and (m.expires_at is null or m.expires_at > ${now})`)?.n ?? 0)
}

/**
 * Newest activity first. Filters are applied inside one bounded query; `fits` lets the caller stop adding
 * items before the encoded frame would exceed its limit.
 */
export function listThreads(tx: BoardTransaction, input: ThreadListInput, now: string, fits: (data: ThreadsDataV1) => boolean): ThreadsDataV1 {
  const session = tx.get<{ id: string; name: string }>(sql`select id, name from sessions where name_key = ${input.session.toLowerCase()}`)
  if (session === undefined) fail(OperationCode.UnknownActor, `unknown session ${input.session}`)
  const participantId = input.participant === null ? null : teammateIdByName(tx, session.id, input.participant)
  const posterId = input.poster === null ? null : teammateIdByName(tx, session.id, input.poster)
  const filters = [sql`t.creator_session_id = ${session.id}`]
  if (participantId !== null) filters.push(sql`exists (select 1 from messages pm where pm.thread_id = t.id
    and (pm.sender_id = ${participantId} or exists (select 1 from message_recipients pa where pa.message_id = pm.id and pa.teammate_id = ${participantId})))`)
  if (posterId !== null) filters.push(sql`t.root_sender_id = ${posterId}`)
  const base = sql`select t.id, t.creator_session_id, t.subject, t.state, t.closed_at, t.closed_by, t.root_sender_id, t.created_at,
    coalesce(max(m.created_at), t.created_at) as last_activity_at, count(m.id) as message_count
    from threads t left join messages m on m.thread_id = t.id
    where ${sql.join(filters, sql` and `)}
    group by t.id`
  const cutoff = new Date(Date.parse(now) - input.staleMinutes * 60_000).toISOString()
  const stateFilter = input.state === null ? sql`1`
    : input.state === ThreadFilterState.Open ? sql`x.state = 'open'`
      : input.state === ThreadFilterState.Closed ? sql`x.state = 'closed'`
        : input.staleMinutes === 0 ? sql`0` : sql`x.state = 'open' and x.last_activity_at < ${cutoff}`
  const total = sequence(tx.get<{ total: number }>(sql`select count(*) as total from (${base}) x where ${stateFilter}`)?.total ?? 0)
  const rows = tx.all<ThreadRow>(sql`select * from (${base}) x where ${stateFilter} order by x.last_activity_at desc, x.id desc limit ${input.max + 1}`)
  const items: ThreadListItemV1[] = []
  for (const row of rows.slice(0, input.max)) {
    const participants = participantsOf(tx, row.id)
    const fallback = row.subject === null ? fallbackOf(tx, row.id) : { text: null, truncated: false }
    items.push({
      threadId: row.id,
      creatorSessionId: row.creator_session_id,
      subject: row.subject,
      state: choice(row.state, Object.values(ThreadState)),
      closedAt: row.closed_at,
      closedBy: row.closed_by === null ? null : identityById(tx, row.closed_by),
      rootSender: row.root_sender_id === null ? null : identityById(tx, row.root_sender_id),
      participants: participants.participants,
      participantsTruncated: participants.truncated,
      lastActivityAt: row.last_activity_at,
      messages: sequence(row.message_count),
      unread: unreadOf(tx, row.id, input.actorId, now),
      stale: row.state === ThreadState.Open && input.staleMinutes > 0 && Date.parse(row.last_activity_at) < Date.parse(cutoff),
      fallback: fallback.text,
      fallbackTruncated: fallback.truncated,
    })
    if (!fits({ session: session.name, threads: items, remaining: total - items.length, total })) {
      items.pop()
      break
    }
  }
  return { session: session.name, threads: items, remaining: total - items.length, total }
}

export function decodeThreadSummary(value: unknown): ThreadSummaryV1 {
  const o = parseObject(value, ["threadId", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender"])
  return {
    threadId: messageId(o["threadId"]),
    creatorSessionId: nullable(o["creatorSessionId"], uuid),
    subject: nullable(o["subject"], text),
    state: choice(o["state"], Object.values(ThreadState)),
    closedAt: nullable(o["closedAt"], stamp),
    closedBy: nullable(o["closedBy"], identityView),
    rootSender: nullable(o["rootSender"], identityView),
  }
}

export function decodeThreadsData(value: unknown): ThreadsDataV1 {
  const d = parseObject(value, ["session", "threads", "remaining", "total"])
  const threads = unique(array(d["threads"], (item) => {
    const o = parseObject(item, ["threadId", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender",
      "participants", "participantsTruncated", "lastActivityAt", "messages", "unread", "stale", "fallback", "fallbackTruncated"])
    return {
      threadId: messageId(o["threadId"]), creatorSessionId: nullable(o["creatorSessionId"], uuid), subject: nullable(o["subject"], text),
      state: choice(o["state"], Object.values(ThreadState)), closedAt: nullable(o["closedAt"], stamp),
      closedBy: nullable(o["closedBy"], identityView), rootSender: nullable(o["rootSender"], identityView),
      participants: unique(array(o["participants"], identityView), (participant) => participant.teammateId),
      participantsTruncated: boolean(o["participantsTruncated"]), lastActivityAt: stamp(o["lastActivityAt"]),
      messages: sequence(o["messages"]), unread: sequence(o["unread"]), stale: boolean(o["stale"]),
      fallback: nullable(o["fallback"], text), fallbackTruncated: boolean(o["fallbackTruncated"]),
    }
  }), (thread) => thread.threadId)
  const total = sequence(d["total"])
  const remaining = sequence(d["remaining"])
  if (threads.length + remaining !== total) fail(OperationCode.InvalidRequest, "inconsistent thread list counts")
  return { session: text(d["session"]), threads, remaining, total }
}

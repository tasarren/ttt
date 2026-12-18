import { sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { ReceiptState } from "../model.ts"
import {
  OperationCode, REQUEST_LIMIT, RESULT_LIMIT, actorRef, array, boolean, canonicalJson, choice, fail,
  messageId, nameText, nullable, parseJson, parseObject, sequence, stamp, text, unique, uuid,
} from "./boundary.ts"
import type { ActorRef, IdentityViewV1, MessageHeaderV1, MessageViewV1, PageKeyV1, ReceiptViewV1 } from "./boundary.ts"
import { before, chronological, decodeThreadSummary, identityView, key, message, messageHeader, receipt as receiptView } from "./results.ts"
import { decodeNotices, eligibleReceipt, notices, parseNotices } from "./notices.ts"
import type { NoticesData, NoticesInput } from "./notices.ts"
import { decodeThreadsData, listThreads, readThread, ThreadFilterState } from "./threads.ts"
import type { ThreadsDataV1 } from "./threads.ts"
import { required } from "./waits.ts"
import type { WaitContext } from "./waits.ts"
import { bodyReferences, fitResult, fitsResult, identity, messageView, receiptView as storedReceipt } from "./views.ts"

const QueryName = { Peek: "peek", Inbox: "inbox", Status: "status", Thread: "thread", Threads: "threads", Notices: "notices", Directory: "directory", AckCheck: "ack-check", Overlap: "overlap", LastChat: "last-chat" } as const
type QueryName = (typeof QueryName)[keyof typeof QueryName]
/** Receipt-neutral identity directory: names and IDs only, never a body or a receipt transition. */
type DirectorySessionV1 = { id: string; name: string; key: string }
type DirectoryTeammateV1 = { id: string; sessionId: string; name: string; key: string; origin: string; previousName: string | null; left: boolean }
type DirectoryBindingV1 = { id: string; teammateId: string; kind: string; descriptor: string }
export type DirectoryDataV1 = {
  sessions: DirectorySessionV1[]
  teammates: DirectoryTeammateV1[]
  bindings: DirectoryBindingV1[]
  unread: { teammateId: string; count: number }[]
}
type QueryInput =
  | { op: "peek"; input: { actor: ActorRef; max: number; latest: boolean; only: string[] | null; from: ActorRef | null; headersOnly: boolean; after: PageKeyV1 | null } }
  | { op: "inbox"; input: { actor: ActorRef } }
  | { op: "status"; input: { messageId: string; max: number; afterPosition: number | null } }
  | { op: "thread"; input: { messageId: string; max: number; headersOnly: boolean; after: PageKeyV1 | null } }
  | { op: "threads"; input: { actor: ActorRef; session: string; state: ThreadFilterState | null; participant: string | null; poster: string | null; max: number; staleMinutes: number } }
  | { op: "notices"; input: NoticesInput }
  | { op: "directory"; input: { session: string | null } }
  | { op: "ack-check"; input: { actor: ActorRef; messageId: string } }
  | { op: "overlap"; input: { actor: ActorRef; targets: ActorRef[] } }
  | { op: "last-chat"; input: { kind: string; descriptor: string } }
export type QueryV1 = QueryInput & { v: 1; queryVersion: 1; callId: string; incarnation: string }
type PeekItem = { message: MessageViewV1 | MessageHeaderV1; receipt: ReceiptViewV1 }
type StatusItem = { position: number; recipient: IdentityViewV1; receipt: ReceiptViewV1 | null }
type ObservedData =
  | { op: "peek"; data: { actor: IdentityViewV1; items: PeekItem[]; unread: number; matching: number; remaining: number; cancelled: number; next: PageKeyV1 | null } }
  | { op: "inbox"; data: { actor: IdentityViewV1; counts: Record<ReceiptState, number>; eligibleUnread: number } }
  | { op: "status"; data: { message: MessageHeaderV1; receipts: StatusItem[]; remaining: number; nextPosition: number | null } }
  | { op: "thread"; data: { threadId: string; creatorSessionId: string | null; subject: string | null; state: "open" | "closed"; closedAt: string | null; closedBy: IdentityViewV1 | null; rootSender: IdentityViewV1 | null; messages: (MessageViewV1 | MessageHeaderV1)[]; remaining: number; next: PageKeyV1 | null } }
  | { op: "threads"; data: ThreadsDataV1 }
  | { op: "notices"; data: NoticesData }
  | { op: "directory"; data: DirectoryDataV1 }
  /** `owed`: the actor holds an ackable receipt for a reply-expected message it has not answered. */
  | { op: "ack-check"; data: { actor: IdentityViewV1; messageId: string; sender: IdentityViewV1; owed: boolean } }
  /** Newest open thread where `actor` still has an unread, unexpired receipt to any of `targets`. */
  | { op: "overlap"; data: { threadId: string | null } }
  /**
   * The chat's teammate: its active one (`active`), else the one it had while that teammate is `offline` (not
   * `left`) and this chat is still its newest chat binding. Null: the chat is outside ttt (never joined, the
   * teammate left, or a newer chat took it).
   */
  | { op: "last-chat"; data: { teammate: IdentityViewV1 | null; active: boolean } }
export type ObservedResultV1 = ObservedData & { queryVersion: 1; kind: "snapshot" | "body-refs" }
type OrderedMessage = { id: string; created_at: string; seq: number; body_bytes: number }

function pageKey(value: unknown): PageKeyV1 {
  const key = parseObject(value, ["timestamp", "seq", "messageId"])
  return { timestamp: stamp(key["timestamp"]), seq: sequence(key["seq"], Number.MIN_SAFE_INTEGER), messageId: messageId(key["messageId"]) }
}

export function parseQuery(value: unknown): QueryV1 {
  if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  const o = parseObject(parseJson(value), ["v", "queryVersion", "callId", "incarnation", "op", "input"])
  if (o["v"] !== 1 || o["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const common = { v: 1, queryVersion: 1, callId: uuid(o["callId"]), incarnation: uuid(o["incarnation"]) } as const
  const op = choice(o["op"], Object.values(QueryName))
  let query: QueryV1
  switch (op) {
    case QueryName.Peek: {
      const i = parseObject(o["input"], ["actor", "max", "latest", "only", "from", "headersOnly", "after"])
      query = { ...common, op, input: { actor: actorRef(i["actor"]), max: sequence(i["max"], 1, 1000), latest: boolean(i["latest"]),
        only: nullable(i["only"], (ids) => unique(array(ids, messageId), (id) => id)), from: nullable(i["from"], actorRef),
        headersOnly: boolean(i["headersOnly"]), after: nullable(i["after"], pageKey) } }
      break
    }
    case QueryName.Inbox: {
      const i = parseObject(o["input"], ["actor"])
      query = { ...common, op, input: { actor: actorRef(i["actor"]) } }
      break
    }
    case QueryName.Status: {
      const i = parseObject(o["input"], ["messageId", "max", "afterPosition"])
      query = { ...common, op, input: { messageId: messageId(i["messageId"]), max: sequence(i["max"], 1, 1000), afterPosition: nullable(i["afterPosition"], sequence) } }
      break
    }
    case QueryName.Thread: {
      const i = parseObject(o["input"], ["messageId", "max", "headersOnly", "after"])
      const after = nullable(i["after"], pageKey)
      if (after !== null && after.seq !== 0) fail(OperationCode.InvalidRequest, "thread cursor sequence must be zero")
      query = { ...common, op, input: { messageId: messageId(i["messageId"]), max: sequence(i["max"], 1, 1000), headersOnly: boolean(i["headersOnly"]), after } }
      break
    }
    case QueryName.Threads: {
      const i = parseObject(o["input"], ["actor", "session", "state", "participant", "poster", "max", "staleMinutes"])
      query = { ...common, op, input: {
        actor: actorRef(i["actor"]), session: nameText(i["session"]),
        state: nullable(i["state"], (value) => choice(value, Object.values(ThreadFilterState))),
        participant: nullable(i["participant"], nameText), poster: nullable(i["poster"], nameText),
        max: sequence(i["max"], 1, 1000), staleMinutes: sequence(i["staleMinutes"], 0, 525_600),
      } }
      break
    }
    case QueryName.Notices:
      query = { ...common, op, input: parseNotices(o["input"]) }
      break
    case QueryName.Directory: {
      const i = parseObject(o["input"], ["session"])
      query = { ...common, op, input: { session: nullable(i["session"], nameText) } }
      break
    }
    case QueryName.AckCheck: {
      const i = parseObject(o["input"], ["actor", "messageId"])
      query = { ...common, op, input: { actor: actorRef(i["actor"]), messageId: messageId(i["messageId"]) } }
      break
    }
    case QueryName.Overlap: {
      const i = parseObject(o["input"], ["actor", "targets"])
      const targets = unique(array(i["targets"], actorRef), (ref) => ref.teammateId)
      if (targets.length === 0) fail(OperationCode.InvalidRequest, "overlap requires at least one target")
      query = { ...common, op, input: { actor: actorRef(i["actor"]), targets } }
      break
    }
    case QueryName.LastChat: {
      const i = parseObject(o["input"], ["kind", "descriptor"])
      query = { ...common, op, input: { kind: text(i["kind"]), descriptor: text(i["descriptor"]) } }
      break
    }
  }
  if (Buffer.byteLength(canonicalJson(query)) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  return query
}

/**
 * A rendered page is chronological, lies past the request cursor in traversal direction, and continues
 * exactly when items remain, from the last traversed item.
 */
function page(keys: PageKeyV1[], after: PageKeyV1 | null, latest: boolean, next: PageKeyV1 | null, remaining: number, last: PageKeyV1 | undefined): void {
  const first = keys[0], end = keys.at(-1)
  if (!chronological(keys) || after !== null && first !== undefined && end !== undefined && (latest ? !before(end, after) : !before(after, first))
    || (remaining > 0) !== (next !== null) || remaining > 0 && last === undefined
    || next !== null && last !== undefined && canonicalJson(next) !== canonicalJson(last)) fail(OperationCode.InvalidRequest, "inconsistent page order or continuation")
}

/** Closed decoding of an observed result for the query that requested it; reuses the retained view decoders. */
export function decodeObserved(value: unknown, query: QueryV1): ObservedResultV1 {
  const o = parseObject(parseJson(value), ["queryVersion", "op", "kind", "data"])
  if (o["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const kind = choice(o["kind"], ["snapshot", "body-refs"])
  if (o["op"] !== query.op) fail(OperationCode.InvalidRequest, "result op differs from query")
  const actorOf = (v: unknown, actor: ActorRef): IdentityViewV1 => {
    const view = identityView(v)
    if (view.sessionId !== actor.sessionId || view.teammateId !== actor.teammateId) fail(OperationCode.InvalidRequest, "result actor differs from query")
    return view
  }
  const view = (headersOnly: boolean) => (v: unknown): MessageViewV1 | MessageHeaderV1 => headersOnly ? messageHeader(v) : message(v)
  let result: ObservedResultV1
  switch (query.op) {
    case QueryName.Peek: {
      const d = parseObject(o["data"], ["actor", "items", "unread", "matching", "remaining", "cancelled", "next"])
      const actor = actorOf(d["actor"], query.input.actor)
      const items = unique(array(d["items"], (v) => {
        const item = parseObject(v, ["message", "receipt"])
        const shown = view(query.input.headersOnly)(item["message"])
        const fact = receiptView(item["receipt"])
        if (fact.messageId !== shown.messageId || fact.recipientId !== actor.teammateId) fail(OperationCode.InvalidRequest, "receipt differs from item")
        return { message: shown, receipt: fact }
      }), (item) => item.message.messageId)
      if (items.length > query.input.max) fail(OperationCode.InvalidRequest, "too many items")
      const { only, from, latest, after } = query.input
      for (const { message: shown, receipt: fact } of items) {
        if (fact.state !== ReceiptState.Unread || !shown.recipients.some((r) => r.teammateId === actor.teammateId)
          || only !== null && !only.includes(shown.messageId)
          || from !== null && (shown.sender.teammateId !== from.teammateId || shown.sender.sessionId !== from.sessionId)) {
          fail(OperationCode.InvalidRequest, "item outside the requested mailbox selection")
        }
      }
      const keys = items.map((item) => key(item.message, item.receipt.seq ?? 0))
      const data = { actor, items, unread: sequence(d["unread"]), matching: sequence(d["matching"]),
        remaining: sequence(d["remaining"]), cancelled: sequence(d["cancelled"]), next: nullable(d["next"], pageKey) }
      // Latest traverses newest first, so its continuation is the oldest shown item.
      page(keys, after, latest, data.next, data.remaining, latest ? keys[0] : keys.at(-1))
      if (data.matching > data.unread || items.length + data.remaining > data.matching) fail(OperationCode.InvalidRequest, "inconsistent mailbox counts")
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Inbox: {
      const d = parseObject(o["data"], ["actor", "counts", "eligibleUnread"])
      const c = parseObject(d["counts"], Object.values(ReceiptState))
      const counts = Object.fromEntries(Object.values(ReceiptState).map((state) => [state, sequence(c[state])])) as Record<ReceiptState, number>
      const eligibleUnread = sequence(d["eligibleUnread"])
      if (eligibleUnread > counts.unread) fail(OperationCode.InvalidRequest, "eligible unread exceeds stored unread")
      result = { queryVersion: 1, op: query.op, kind, data: { actor: actorOf(d["actor"], query.input.actor), counts, eligibleUnread } }
      break
    }
    case QueryName.Status: {
      const d = parseObject(o["data"], ["message", "receipts", "remaining", "nextPosition"])
      const header = messageHeader(d["message"])
      if (header.messageId !== query.input.messageId) fail(OperationCode.InvalidRequest, "result message differs from query")
      const receipts = unique(array(d["receipts"], (v) => {
        const item = parseObject(v, ["position", "recipient", "receipt"])
        const recipient = identityView(item["recipient"])
        const receipt = nullable(item["receipt"], receiptView)
        if (receipt !== null && (receipt.messageId !== header.messageId || receipt.recipientId !== recipient.teammateId)) fail(OperationCode.InvalidRequest, "receipt differs from recipient")
        return { position: sequence(item["position"]), recipient, receipt }
      }), (item) => String(item.position))
      if (receipts.length > query.input.max) fail(OperationCode.InvalidRequest, "too many receipts")
      // Positions need not be contiguous, so check audience membership and order, not an index.
      const { afterPosition } = query.input
      let previous = { position: afterPosition ?? -1, index: -1 }
      for (const item of receipts) {
        const index = header.recipients.findIndex((r) => r.teammateId === item.recipient.teammateId && r.sessionId === item.recipient.sessionId)
        if (index <= previous.index || item.position <= previous.position) fail(OperationCode.InvalidRequest, "receipt outside the message audience order")
        previous = { position: item.position, index }
      }
      const remaining = sequence(d["remaining"])
      const nextPosition = nullable(d["nextPosition"], sequence)
      if (receipts.length + remaining > header.recipients.length || (remaining > 0) !== (nextPosition !== null)
        || nextPosition !== null && nextPosition !== receipts.at(-1)?.position) fail(OperationCode.InvalidRequest, "inconsistent status continuation")
      result = { queryVersion: 1, op: query.op, kind, data: { message: header, receipts, remaining, nextPosition } }
      break
    }
    case QueryName.Thread: {
      const d = parseObject(o["data"], ["threadId", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender", "messages", "remaining", "next"])
      const messages = unique(array(d["messages"], view(query.input.headersOnly)), (item) => item.messageId)
      if (messages.length > query.input.max) fail(OperationCode.InvalidRequest, "too many messages")
      const summary = decodeThreadSummary({ threadId: d["threadId"], creatorSessionId: d["creatorSessionId"], subject: d["subject"],
        state: d["state"], closedAt: d["closedAt"], closedBy: d["closedBy"], rootSender: d["rootSender"] })
      const data = { ...summary, messages, remaining: sequence(d["remaining"]), next: nullable(d["next"], pageKey) }
      if (messages.some((item) => item.threadId !== data.threadId || item.creatorSessionId !== data.creatorSessionId)) fail(OperationCode.InvalidRequest, "message outside the thread")
      const keys = messages.map((item) => key(item, 0))
      page(keys, query.input.after, false, data.next, data.remaining, keys.at(-1))
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Threads: {
      const data = decodeThreadsData(o["data"])
      if (data.threads.length > query.input.max) fail(OperationCode.InvalidRequest, "too many threads")
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Notices:
      result = { queryVersion: 1, op: query.op, kind, data: decodeNotices(o["data"], query.input) }
      break
    case QueryName.Directory: {
      const d = parseObject(o["data"], ["sessions", "teammates", "bindings", "unread"])
      const sessions = unique(array(d["sessions"], (value) => {
        const item = parseObject(value, ["id", "name", "key"])
        return { id: uuid(item["id"]), name: text(item["name"]), key: text(item["key"]) }
      }), (item) => item.id)
      const teammateIds = new Set<string>()
      const teammates = unique(array(d["teammates"], (value) => {
        const item = parseObject(value, ["id", "sessionId", "name", "key", "origin", "previousName", "left"])
        const teammate = { id: uuid(item["id"]), sessionId: uuid(item["sessionId"]), name: text(item["name"]), key: text(item["key"]), origin: text(item["origin"]),
          previousName: nullable(item["previousName"], text), left: boolean(item["left"]) }
        if (!sessions.some((session) => session.id === teammate.sessionId)) fail(OperationCode.InvalidRequest, "teammate outside the directory")
        teammateIds.add(teammate.id)
        return teammate
      }), (item) => item.id)
      if (query.input.session !== null && sessions.some((session) => session.key !== session.name.toLowerCase())) fail(OperationCode.InvalidRequest, "directory key")
      const bindings = unique(array(d["bindings"], (value) => {
        const item = parseObject(value, ["id", "teammateId", "kind", "descriptor"])
        const teammateId = uuid(item["teammateId"])
        if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "binding outside the directory")
        return { id: uuid(item["id"]), teammateId, kind: text(item["kind"]), descriptor: text(item["descriptor"]) }
      }), (item) => item.id)
      const unread = unique(array(d["unread"], (value) => {
        const item = parseObject(value, ["teammateId", "count"])
        const teammateId = uuid(item["teammateId"])
        if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "unread count outside the directory")
        return { teammateId, count: sequence(item["count"]) }
      }), (item) => item.teammateId)
      result = { queryVersion: 1, op: query.op, kind, data: { sessions, teammates, bindings, unread } }
      break
    }
    case QueryName.AckCheck: {
      const d = parseObject(o["data"], ["actor", "messageId", "sender", "owed"])
      if (messageId(d["messageId"]) !== query.input.messageId) fail(OperationCode.InvalidRequest, "result message differs from query")
      result = { queryVersion: 1, op: query.op, kind, data: { actor: actorOf(d["actor"], query.input.actor), messageId: query.input.messageId,
        sender: identityView(d["sender"]), owed: boolean(d["owed"]) } }
      break
    }
    case QueryName.Overlap: {
      const d = parseObject(o["data"], ["threadId"])
      result = { queryVersion: 1, op: query.op, kind, data: { threadId: nullable(d["threadId"], messageId) } }
      break
    }
    case QueryName.LastChat: {
      const d = parseObject(o["data"], ["teammate", "active"])
      result = { queryVersion: 1, op: query.op, kind, data: { teammate: nullable(d["teammate"], identityView), active: boolean(d["active"]) } }
      break
    }
  }
  const references = bodyReferences(result)
  if (kind === "body-refs" ? references.length === 0 : references.length !== 0) fail(OperationCode.InvalidRequest, "kind differs from body references")
  return result
}

/** One caller-owned read transaction supplies both page content and exact snapshot counts. */
export function querySnapshot(tx: BoardTransaction, query: QueryV1, now: string, context: WaitContext | null = null): ObservedResultV1 {
  stamp(now)
  switch (query.op) {
    case QueryName.Peek: return peek(tx, query, now)
    case QueryName.Inbox: return inbox(tx, query, now)
    case QueryName.Status: return status(tx, query)
    case QueryName.Thread: return thread(tx, query)
    case QueryName.Threads: {
      const input = query.input
      const actor = identity(tx, input.actor)
      const data = listThreads(tx, { actorId: actor.teammateId, session: input.session, state: input.state,
        participant: input.participant, poster: input.poster, max: input.max, staleMinutes: input.staleMinutes }, now,
      (candidate) => fitsResult({ queryVersion: 1, op: QueryName.Threads, kind: "snapshot", data: candidate }, query.incarnation, null))
      const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.Threads, kind: "snapshot", data }
      fitResult(output, query.incarnation, null)
      return output
    }
    case QueryName.Notices: {
      const output: ObservedResultV1 = { queryVersion: 1, op: query.op, kind: "snapshot", data: notices(tx, query.input, now, required(context)) }
      fitResult(output, query.incarnation, null)
      return output
    }
    case QueryName.Directory: return directory(tx, query, now)
    case QueryName.AckCheck: return ackCheck(tx, query, now)
    case QueryName.Overlap: return overlap(tx, query, now)
    case QueryName.LastChat: return lastChat(tx, query)
  }
}

/** The newest binding of one chat, so a resumed chat can rejoin the teammate it had (see the result type). */
function lastChat(tx: BoardTransaction, query: Extract<QueryV1, { op: "last-chat" }>): ObservedResultV1 {
  // Only the chat's newest binding counts: an older teammate of a chat that later joined another never comes back.
  const row = tx.get<{ teammate_id: string; session_id: string; active: number }>(sql`select b.teammate_id, t.session_id, b.active
    from (select * from runtime_bindings where kind = ${query.input.kind} and descriptor = ${query.input.descriptor}
      order by active desc, created_at desc limit 1) b join teammates t on t.id = b.teammate_id
    where b.active = 1 or (t.left_at is null
      and not exists (select 1 from runtime_bindings n where n.teammate_id = b.teammate_id and n.kind <> 'tmux' and n.created_at > b.created_at))`)
  const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.LastChat, kind: "snapshot", data: {
    teammate: row === undefined ? null : identity(tx, { sessionId: row.session_id, teammateId: row.teammate_id }), active: row?.active === 1 } }
  fitResult(output, query.incarnation, null)
  return output
}

/** Receipts that `ack` and `ack --all` may still change: read, or unread and not expired. */
export function ackable(now: string): SQL {
  return sql`(r.state='read' or (r.state='unread' and (m.expires_at is null or m.expires_at>${now})))`
}

/** A reply-expected message that `actorId` has not answered; an ack never answers it. */
export function owesReply(actorId: string): SQL {
  return sql`(m.reply_expected=1 and not exists(select 1 from messages x where x.in_reply_to=m.id and x.sender_id=${actorId}))`
}

function ackCheck(tx: BoardTransaction, query: Extract<QueryV1, { op: "ack-check" }>, now: string): ObservedResultV1 {
  const input = query.input
  const actor = identity(tx, input.actor)
  const sender = tx.get<{ teammate_id: string; session_id: string }>(sql`select t.id as teammate_id, t.session_id from messages m
    join teammates t on t.id = m.sender_id where m.id = ${input.messageId}`)
  if (sender === undefined) fail(OperationCode.UnknownMessage)
  const owed = tx.get(sql`select 1 from receipts r join messages m on m.id = r.message_id
    where m.id = ${input.messageId} and r.recipient_id = ${actor.teammateId} and ${ackable(now)} and ${owesReply(actor.teammateId)}`) !== undefined
  const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.AckCheck, kind: "snapshot", data: {
    actor, messageId: input.messageId, sender: identity(tx, { sessionId: sender.session_id, teammateId: sender.teammate_id }), owed } }
  fitResult(output, query.incarnation, null)
  return output
}

/** Receipt-neutral lookup of the sender's newest open thread with unread, unexpired mail to any resolved target (REQ-46). */
function overlap(tx: BoardTransaction, query: Extract<QueryV1, { op: "overlap" }>, now: string): ObservedResultV1 {
  const actor = identity(tx, query.input.actor)
  const targetIds = query.input.targets.map((target) => identity(tx, target).teammateId)
  const found = tx.get<{ thread_id: string }>(sql`select m.thread_id from receipts r
    join messages m on m.id = r.message_id join threads t on t.id = m.thread_id
    where t.state = 'open' and m.sender_id = ${actor.teammateId}
      and r.recipient_id in (select value from json_each(${JSON.stringify(targetIds)}))
      and r.state = 'unread' and (m.expires_at is null or m.expires_at > ${now})
    order by m.created_at desc, m.store_seq desc, m.id desc limit 1`)
  const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.Overlap, kind: "snapshot", data: { threadId: found?.thread_id ?? null } }
  fitResult(output, query.incarnation, null)
  return output
}

function count(tx: BoardTransaction, query: SQL): number {
  const row = tx.get<{ total: number }>(query)
  if (row === undefined) fail(OperationCode.IncompatibleResult, "count query returned no row")
  return sequence(row.total)
}

function keyOf(row: OrderedMessage): PageKeyV1 {
  return { timestamp: stamp(row.created_at), seq: sequence(row.seq, Number.MIN_SAFE_INTEGER), messageId: messageId(row.id) }
}

function afterKey(key: PageKeyV1 | null, latest: boolean, receiptSequence: boolean): SQL {
  if (key === null) return sql`1`
  const direction = latest ? sql`<` : sql`>`
  const seq = receiptSequence ? sql`coalesce(r.mailbox_seq, 0)` : sql`0`
  return sql`(m.created_at, ${seq}, m.id) ${direction} (${key.timestamp}, ${key.seq}, ${key.messageId})`
}

function project(tx: BoardTransaction, row: OrderedMessage, headersOnly: boolean, reference = false): MessageViewV1 | MessageHeaderV1 {
  return headersOnly ? messageView(tx, row.id, { header: true })
    : messageView(tx, row.id, { reference: reference || row.body_bytes > RESULT_LIMIT })
}

function hasReference(message: MessageViewV1 | MessageHeaderV1): boolean {
  return "body" in message && message.body.kind === "reference"
}

function peek(tx: BoardTransaction, query: Extract<QueryV1, { op: "peek" }>, now: string): ObservedResultV1 {
  const input = query.input
  const actor = identity(tx, input.actor)
  if (input.from !== null) identity(tx, input.from)
  const eligible = eligibleReceipt(actor.teammateId, now)
  const filter = sql`${eligible} and ${input.from === null ? sql`1` : sql`m.sender_id = ${input.from.teammateId}`}
    and ${input.only === null ? sql`1` : sql`m.id in (select value from json_each(${JSON.stringify(input.only)}))`}`
  if (input.after !== null) {
    const cursor = tx.get<{ created_at: string; seq: number; sender_id: string }>(sql`select m.created_at,
      coalesce(r.mailbox_seq, 0) as seq, m.sender_id from receipts r join messages m on m.id = r.message_id
      where r.recipient_id = ${actor.teammateId} and m.id = ${input.after.messageId}`)
    if (cursor === undefined || cursor.created_at !== input.after.timestamp || cursor.seq !== input.after.seq
      || input.from !== null && cursor.sender_id !== input.from.teammateId
      || input.only !== null && !input.only.includes(input.after.messageId)) fail(OperationCode.InvalidRequest, "cursor does not match mailbox selection")
  }
  const traversal = afterKey(input.after, input.latest, true)
  const source = sql`from receipts r join messages m on m.id = r.message_id`
  const unread = count(tx, sql`select count(*) as total ${source} where ${eligible}`)
  const matching = count(tx, sql`select count(*) as total ${source} where ${filter}`)
  const total = count(tx, sql`select count(*) as total ${source} where ${filter} and ${traversal}`)
  const cancelled = count(tx, sql`select count(*) as total from receipts where recipient_id = ${actor.teammateId} and state = 'cancelled'`)
  const order = input.latest ? sql`desc` : sql`asc`
  const rows = tx.all<OrderedMessage>(sql`select m.id, m.created_at, coalesce(r.mailbox_seq, 0) as seq, m.body_bytes
    ${source} where ${filter} and ${traversal} order by m.created_at ${order}, coalesce(r.mailbox_seq, 0) ${order}, m.id ${order} limit ${input.max}`)
  const items: PeekItem[] = []
  let last: PageKeyV1 | null = null
  const result = (): ObservedResultV1 => ({ queryVersion: 1, op: QueryName.Peek,
    kind: items.some((item) => hasReference(item.message)) ? "body-refs" : "snapshot",
    data: { actor, items: input.latest ? items.toReversed() : [...items], unread, matching,
      remaining: total - items.length, cancelled, next: total > items.length ? last : null } })
  for (const row of rows) {
    const receipt = storedReceipt(tx, row.id, actor.teammateId)
    if (receipt === null) fail(OperationCode.IncompatibleResult, "selected receipt is missing")
    const oldLast = last
    const item = { message: project(tx, row, input.headersOnly), receipt }
    if (items.length > 0 && hasReference(item.message)) break
    items.push(item)
    last = keyOf(row)
    if (fitsResult(result(), query.incarnation, null)) continue
    if (items.length === 1 && !input.headersOnly) {
      item.message = project(tx, row, false, true)
      fitResult(result(), query.incarnation, null)
      continue
    }
    items.pop()
    last = oldLast
    if (items.length === 0) fail(OperationCode.ResultTooLarge)
    break
  }
  const output = result()
  fitResult(output, query.incarnation, null)
  return output
}

function directory(tx: BoardTransaction, query: Extract<QueryV1, { op: "directory" }>, now: string): ObservedResultV1 {
  stamp(now)
  const key = query.input.session === null ? null : query.input.session.toLowerCase()
  const sessions = tx.all<{ id: string; name: string; name_key: string }>(key === null
    ? sql`select id, name, name_key from sessions order by name_key`
    : sql`select id, name, name_key from sessions where name_key = ${key} order by name_key`)
  const teammates = tx.all<{ id: string; session_id: string; name: string; name_key: string; origin: string; previous_name: string | null; left_at: string | null }>(key === null
    ? sql`select id, session_id, name, name_key, origin, previous_name, left_at from teammates order by session_id, name_key`
    : sql`select t.id, t.session_id, t.name, t.name_key, t.origin, t.previous_name, t.left_at from teammates t join sessions s on s.id = t.session_id
      where s.name_key = ${key} order by t.name_key`)
  const allowed = new Set(teammates.map((teammate) => teammate.id))
  const bindings = tx.all<{ id: string; teammate_id: string; kind: string; descriptor: string }>(
    sql`select id, teammate_id, kind, descriptor from runtime_bindings where active = 1 order by teammate_id`,
  ).filter((binding) => allowed.has(binding.teammate_id))
  // Same eligibility rule as eligibleReceipt(): keep in step with it so a future change cannot miss this aggregate.
  const unread = tx.all<{ recipient_id: string; total: number }>(
    sql`select r.recipient_id, count(*) as total from receipts r join messages m on m.id = r.message_id
      where r.state = 'unread' and (m.expires_at is null or m.expires_at > ${now}) group by r.recipient_id`,
  ).filter((row) => allowed.has(row.recipient_id))
  const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.Directory, kind: "snapshot", data: {
    sessions: sessions.map((session) => ({ id: session.id, name: session.name, key: session.name_key })),
    teammates: teammates.map((teammate) => ({ id: teammate.id, sessionId: teammate.session_id, name: teammate.name, key: teammate.name_key, origin: teammate.origin, previousName: teammate.previous_name, left: teammate.left_at !== null })),
    bindings: bindings.map((binding) => ({ id: binding.id, teammateId: binding.teammate_id, kind: binding.kind, descriptor: binding.descriptor })),
    unread: unread.map((row) => ({ teammateId: row.recipient_id, count: sequence(row.total) })),
  } }
  fitResult(output, query.incarnation, null)
  return output
}

function inbox(tx: BoardTransaction, query: Extract<QueryV1, { op: "inbox" }>, now: string): ObservedResultV1 {
  const actor = identity(tx, query.input.actor)
  const counts: Record<ReceiptState, number> = { unread: 0, read: 0, acked: 0, cancelled: 0, superseded: 0 }
  const rows = tx.all<{ state: string; total: number }>(sql`select state, count(*) as total from receipts
    where recipient_id = ${actor.teammateId} group by state`)
  for (const row of rows) counts[choice(row.state, Object.values(ReceiptState))] = sequence(row.total)
  const eligibleUnread = count(tx, sql`select count(*) as total from receipts r join messages m on m.id = r.message_id
    where ${eligibleReceipt(actor.teammateId, now)}`)
  const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.Inbox, kind: "snapshot", data: { actor, counts, eligibleUnread } }
  fitResult(output, query.incarnation, null)
  return output
}

function status(tx: BoardTransaction, query: Extract<QueryV1, { op: "status" }>): ObservedResultV1 {
  const input = query.input
  const message = messageView(tx, input.messageId, { header: true })
  if (input.afterPosition !== null && tx.get(sql`select position from message_recipients
    where message_id = ${input.messageId} and position = ${input.afterPosition}`) === undefined) {
    fail(OperationCode.InvalidRequest, "cursor does not match message audience")
  }
  const filter = sql`a.message_id = ${input.messageId} and ${input.afterPosition === null ? sql`1` : sql`a.position > ${input.afterPosition}`}`
  const total = count(tx, sql`select count(*) as total from message_recipients a where ${filter}`)
  const rows = tx.all<{ position: number; teammate_id: string; session_id: string }>(sql`select a.position, a.teammate_id, t.session_id
    from message_recipients a join teammates t on t.id = a.teammate_id where ${filter} order by a.position limit ${input.max}`)
  const receipts: StatusItem[] = []
  const result = (): ObservedResultV1 => ({ queryVersion: 1, op: QueryName.Status, kind: "snapshot", data: {
    message, receipts: [...receipts], remaining: total - receipts.length,
    nextPosition: total > receipts.length ? receipts.at(-1)?.position ?? null : null,
  } })
  for (const row of rows) {
    receipts.push({ position: sequence(row.position), recipient: identity(tx, { sessionId: row.session_id, teammateId: row.teammate_id }),
      receipt: storedReceipt(tx, input.messageId, row.teammate_id) })
    if (fitsResult(result(), query.incarnation, null)) continue
    receipts.pop()
    if (receipts.length === 0) fail(OperationCode.ResultTooLarge)
    break
  }
  const output = result()
  fitResult(output, query.incarnation, null)
  return output
}

function thread(tx: BoardTransaction, query: Extract<QueryV1, { op: "thread" }>): ObservedResultV1 {
  const input = query.input
  const root = tx.get<{ id: string }>(sql`select id from threads
    where id = coalesce((select thread_id from messages where id = ${input.messageId}), ${input.messageId})`)
  if (root === undefined) fail(OperationCode.UnknownMessage)
  const summary = readThread(tx, root.id)
  if (input.after !== null && tx.get(sql`select id from messages where id = ${input.after.messageId}
    and thread_id = ${root.id} and created_at = ${input.after.timestamp}`) === undefined) {
    fail(OperationCode.InvalidRequest, "cursor does not match thread")
  }
  const filter = sql`m.thread_id = ${root.id} and ${afterKey(input.after, false, false)}`
  const total = count(tx, sql`select count(*) as total from messages m where ${filter}`)
  const rows = tx.all<OrderedMessage>(sql`select m.id, m.created_at, 0 as seq, m.body_bytes from messages m
    where ${filter} order by m.created_at, m.id limit ${input.max}`)
  const messages: (MessageViewV1 | MessageHeaderV1)[] = []
  let last: PageKeyV1 | null = null
  const result = (): ObservedResultV1 => ({ queryVersion: 1, op: QueryName.Thread,
    kind: messages.some(hasReference) ? "body-refs" : "snapshot", data: { ...summary, messages: [...messages],
      remaining: total - messages.length, next: total > messages.length ? last : null } })
  for (const row of rows) {
    const oldLast = last
    const message = project(tx, row, input.headersOnly)
    if (messages.length > 0 && hasReference(message)) break
    messages.push(message)
    last = keyOf(row)
    if (fitsResult(result(), query.incarnation, null)) continue
    if (messages.length === 1 && !input.headersOnly) {
      messages[0] = project(tx, row, false, true)
      fitResult(result(), query.incarnation, null)
      continue
    }
    messages.pop()
    last = oldLast
    if (messages.length === 0) fail(OperationCode.ResultTooLarge)
    break
  }
  const output = result()
  fitResult(output, query.incarnation, null)
  return output
}

import { and, asc, count, desc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

import {
  OperationCode,
  QueryOp,
  REQUEST_LIMIT,
  RESULT_LIMIT,
  ReceiptState,
  RuntimeBindingKind,
  ThreadFilterState,
  canonicalJson,
} from "@ttt/core"
import type {
  ActorRef,
  IdentityViewV1,
  MessageHeaderV1,
  MessageViewV1,
  ObservedResultV1,
  PageKeyV1,
  QueryV1,
  ReceiptViewV1,
} from "@ttt/core"
import {
  anyId,
  array,
  boolean,
  choice,
  fail,
  messageId,
  messageRecipients,
  messages,
  nameText,
  nullable,
  parseJson,
  parseObject,
  receipts,
  runtimeBindings,
  sequence,
  sessions,
  stamp,
  teammates,
  text,
  threads,
  unique,
  uuid,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { RequestParser } from "../mailbox/request-parser.ts"
import { ResultCodec } from "../mailbox/result-codec.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { ThreadRepository } from "./thread-repository.ts"
import { ViewBuilder } from "./view-builder.ts"
import { WaitRepository } from "./wait-repository.ts"
import type { WaitContext } from "./wait-repository.ts"

const QueryName = QueryOp
const codec = new ResultCodec()
const { actorRef } = new RequestParser()
const { identityView, receipt: receiptView } = codec
const key = (message: { timestamp: string; messageId: string }, seq: number): PageKeyV1 => codec.pageKey(message, seq)
const fitResult = (result: unknown, incarnation: string, requestId: string | null): void => { codec.requireFit(result, incarnation, requestId) }
const fitsResult = (result: unknown, incarnation: string, requestId: string | null): boolean => codec.fits(result, incarnation, requestId)
type PeekItem = { message: MessageViewV1 | MessageHeaderV1; receipt: ReceiptViewV1 }
type StatusItem = { position: number; recipient: IdentityViewV1; receipt: ReceiptViewV1 | null }
type OrderedMessage = { id: string; createdAt: string; seq: number; bodyBytes: number }

function pageKey(value: unknown): PageKeyV1 {
  const key = parseObject(value, ["timestamp", "seq", "messageId"])
  return { timestamp: stamp(key["timestamp"]), seq: sequence(key["seq"], Number.MIN_SAFE_INTEGER), messageId: messageId(key["messageId"]) }
}

function parseQuery(value: unknown): QueryV1 {
  if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  const frame = parseObject(parseJson(value), ["v", "queryVersion", "callId", "incarnation", "op", "input"])
  if (frame["v"] !== 1 || frame["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const common = { v: 1, queryVersion: 1, callId: uuid(frame["callId"]), incarnation: uuid(frame["incarnation"]) } as const
  const op = choice(frame["op"], Object.values(QueryName))
  let query: QueryV1
  switch (op) {
    case QueryName.Peek: {
      const fields = parseObject(frame["input"], ["actor", "max", "latest", "only", "from", "headersOnly", "after"])
      query = { ...common, op, input: { actor: actorRef(fields["actor"]), max: sequence(fields["max"], 1, 1000), latest: boolean(fields["latest"]),
        only: nullable(fields["only"], (ids) => unique(array(ids, messageId), (id) => id)), from: nullable(fields["from"], actorRef),
        headersOnly: boolean(fields["headersOnly"]), after: nullable(fields["after"], pageKey) } }
      break
    }
    case QueryName.Inbox: {
      const fields = parseObject(frame["input"], ["actor"])
      query = { ...common, op, input: { actor: actorRef(fields["actor"]) } }
      break
    }
    case QueryName.Status: {
      const fields = parseObject(frame["input"], ["messageId", "max", "afterPosition"])
      const input = {
        messageId: anyId(fields["messageId"]),
        max: sequence(fields["max"], 1, 1000),
        afterPosition: nullable(fields["afterPosition"], sequence),
      }
      query = { ...common, op, input }
      break
    }
    case QueryName.Thread: {
      const fields = parseObject(frame["input"], ["messageId", "max", "headersOnly", "after"])
      const after = nullable(fields["after"], pageKey)
      if (after !== null && after.seq !== 0) fail(OperationCode.InvalidRequest, "thread cursor sequence must be zero")
      const input = {
        messageId: anyId(fields["messageId"]),
        max: sequence(fields["max"], 1, 1000),
        headersOnly: boolean(fields["headersOnly"]),
        after,
      }
      query = { ...common, op, input }
      break
    }
    case QueryName.Threads: {
      const fields = parseObject(frame["input"], ["actor", "session", "state", "participant", "poster", "max", "staleMinutes"])
      query = { ...common, op, input: {
        actor: actorRef(fields["actor"]), session: nameText(fields["session"]),
        state: nullable(fields["state"], (value) => choice(value, Object.values(ThreadFilterState))),
        participant: nullable(fields["participant"], nameText), poster: nullable(fields["poster"], nameText),
        max: sequence(fields["max"], 1, 1000), staleMinutes: sequence(fields["staleMinutes"], 0, 525_600),
      } }
      break
    }
    case QueryName.Notices:
      query = { ...common, op, input: NoticeRepository.parseInput(frame["input"]) }
      break
    case QueryName.Directory: {
      const fields = parseObject(frame["input"], ["session"])
      query = { ...common, op, input: { session: nullable(fields["session"], nameText) } }
      break
    }
    case QueryName.LastChat: {
      const fields = parseObject(frame["input"], ["kind", "descriptor"])
      query = { ...common, op, input: { kind: text(fields["kind"]), descriptor: text(fields["descriptor"]) } }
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
function page(
  keys: PageKeyV1[],
  after: PageKeyV1 | null,
  latest: boolean,
  next: PageKeyV1 | null,
  remaining: number,
  last: PageKeyV1 | undefined,
): void {
  const first = keys[0]
  const end = keys.at(-1)
  let pastCursor = true
  if (after !== null && first !== undefined && end !== undefined) {
    pastCursor = latest ? codec.before(end, after) : codec.before(after, first)
  }
  const continues = (remaining > 0) === (next !== null) && !(remaining > 0 && last === undefined)
  const continuesFromLast = next === null || last === undefined || canonicalJson(next) === canonicalJson(last)
  if (!codec.chronological(keys) || !pastCursor || !continues || !continuesFromLast) {
    fail(OperationCode.InvalidRequest, "inconsistent page order or continuation")
  }
}

function decodeObserved(value: unknown, query: QueryV1): ObservedResultV1 {
  const frame = parseObject(parseJson(value), ["queryVersion", "op", "kind", "data"])
  if (frame["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const kind = choice(frame["kind"], ["snapshot", "body-refs"])
  if (frame["op"] !== query.op) fail(OperationCode.InvalidRequest, "result op differs from query")
  const actorOf = (value: unknown, actor: ActorRef): IdentityViewV1 => {
    const view = identityView(value)
    if (view.sessionId !== actor.sessionId || view.teammateId !== actor.teammateId) {
      fail(OperationCode.InvalidRequest, "result actor differs from query")
    }
    return view
  }
  const view = (headersOnly: boolean) => (value: unknown): MessageViewV1 | MessageHeaderV1 => {
    return headersOnly ? codec.messageHeader(value) : codec.message(value)
  }
  let result: ObservedResultV1
  switch (query.op) {
    case QueryName.Peek: {
      const payload = parseObject(frame["data"], ["actor", "items", "unread", "matching", "remaining", "cancelled", "next"])
      const actor = actorOf(payload["actor"], query.input.actor)
      const items = unique(array(payload["items"], (value) => {
        const item = parseObject(value, ["message", "receipt"])
        const shown = view(query.input.headersOnly)(item["message"])
        const fact = receiptView(item["receipt"])
        if (fact.messageId !== shown.messageId || fact.recipientId !== actor.teammateId) {
          fail(OperationCode.InvalidRequest, "receipt differs from item")
        }
        return { message: shown, receipt: fact }
      }), (item) => item.message.messageId)
      if (items.length > query.input.max) fail(OperationCode.InvalidRequest, "too many items")
      const { only, from, latest, after } = query.input
      for (const { message: shown, receipt: fact } of items) {
        if (fact.state !== ReceiptState.Unread || !shown.recipients.some((recipient) => recipient.teammateId === actor.teammateId)
          || only !== null && !only.includes(shown.messageId)
          || from !== null && (shown.sender.teammateId !== from.teammateId || shown.sender.sessionId !== from.sessionId)) {
          fail(OperationCode.InvalidRequest, "item outside the requested mailbox selection")
        }
      }
      const keys = items.map((item) => key(item.message, item.receipt.seq ?? 0))
      const data = { actor, items, unread: sequence(payload["unread"]), matching: sequence(payload["matching"]),
        remaining: sequence(payload["remaining"]), cancelled: sequence(payload["cancelled"]), next: nullable(payload["next"], pageKey) }
      // Latest traverses newest first, so its continuation is the oldest shown item.
      page(keys, after, latest, data.next, data.remaining, latest ? keys[0] : keys.at(-1))
      if (data.matching > data.unread || items.length + data.remaining > data.matching) {
        fail(OperationCode.InvalidRequest, "inconsistent mailbox counts")
      }
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Inbox: {
      const payload = parseObject(frame["data"], ["actor", "counts", "eligibleUnread"])
      const countFields = parseObject(payload["counts"], Object.values(ReceiptState))
      const countEntries = Object.values(ReceiptState).map((state) => [state, sequence(countFields[state])])
      const counts = Object.fromEntries(countEntries) as Record<ReceiptState, number>
      const eligibleUnread = sequence(payload["eligibleUnread"])
      if (eligibleUnread > counts.unread) fail(OperationCode.InvalidRequest, "eligible unread exceeds stored unread")
      result = { queryVersion: 1, op: query.op, kind, data: { actor: actorOf(payload["actor"], query.input.actor), counts, eligibleUnread } }
      break
    }
    case QueryName.Status: {
      const payload = parseObject(frame["data"], ["message", "receipts", "remaining", "nextPosition"])
      const header = codec.messageHeader(payload["message"])
      if (header.messageId !== query.input.messageId && header.ref !== query.input.messageId) {
        fail(OperationCode.InvalidRequest, "result message differs from query")
      }
      const receipts = unique(array(payload["receipts"], (value) => {
        const item = parseObject(value, ["position", "recipient", "receipt"])
        const recipient = identityView(item["recipient"])
        const receipt = nullable(item["receipt"], receiptView)
        const foreign = receipt !== null && (receipt.messageId !== header.messageId || receipt.recipientId !== recipient.teammateId)
        if (foreign) fail(OperationCode.InvalidRequest, "receipt differs from recipient")
        return { position: sequence(item["position"]), recipient, receipt }
      }), (item) => String(item.position))
      if (receipts.length > query.input.max) fail(OperationCode.InvalidRequest, "too many receipts")
      // Positions need not be contiguous, so check audience membership and order, not an index.
      const { afterPosition } = query.input
      let previous = { position: afterPosition ?? -1, index: -1 }
      for (const item of receipts) {
        const index = header.recipients.findIndex((recipient) => {
          return recipient.teammateId === item.recipient.teammateId && recipient.sessionId === item.recipient.sessionId
        })
        if (index <= previous.index || item.position <= previous.position) {
          fail(OperationCode.InvalidRequest, "receipt outside the message audience order")
        }
        previous = { position: item.position, index }
      }
      const remaining = sequence(payload["remaining"])
      const nextPosition = nullable(payload["nextPosition"], sequence)
      if (receipts.length + remaining > header.recipients.length || (remaining > 0) !== (nextPosition !== null)
        || nextPosition !== null && nextPosition !== receipts.at(-1)?.position) fail(OperationCode.InvalidRequest, "inconsistent status continuation")
      result = { queryVersion: 1, op: query.op, kind, data: { message: header, receipts, remaining, nextPosition } }
      break
    }
    case QueryName.Thread: {
      const summaryFields = ["threadId", "ref", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender"] as const
      const payload = parseObject(frame["data"], [...summaryFields, "messages", "remaining", "next"])
      const messages = unique(array(payload["messages"], view(query.input.headersOnly)), (item) => item.messageId)
      if (messages.length > query.input.max) fail(OperationCode.InvalidRequest, "too many messages")
      const summary = codec.threadSummary(Object.fromEntries(summaryFields.map((field) => [field, payload[field]])))
      const data = { ...summary, messages, remaining: sequence(payload["remaining"]), next: nullable(payload["next"], pageKey) }
      const outside = messages.some((item) => item.threadId !== data.threadId || item.creatorSessionId !== data.creatorSessionId)
      if (outside) fail(OperationCode.InvalidRequest, "message outside the thread")
      const keys = messages.map((item) => key(item, 0))
      page(keys, query.input.after, false, data.next, data.remaining, keys.at(-1))
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Threads: {
      const data = ThreadRepository.decodeList(frame["data"])
      if (data.threads.length > query.input.max) fail(OperationCode.InvalidRequest, "too many threads")
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
    case QueryName.Notices:
      result = { queryVersion: 1, op: query.op, kind, data: NoticeRepository.decode(frame["data"], query.input) }
      break
    case QueryName.Directory: {
      const payload = parseObject(frame["data"], ["sessions", "teammates", "bindings", "unread"])
      const sessions = unique(array(payload["sessions"], (value) => {
        const item = parseObject(value, ["id", "name", "key"])
        return { id: uuid(item["id"]), name: text(item["name"]), key: text(item["key"]) }
      }), (item) => item.id)
      const teammateIds = new Set<string>()
      const teammates = unique(array(payload["teammates"], (value) => {
        const item = parseObject(value, ["id", "sessionId", "name", "key", "origin", "previousName", "left"])
        const teammate = {
          id: uuid(item["id"]),
          sessionId: uuid(item["sessionId"]),
          name: text(item["name"]),
          key: text(item["key"]),
          origin: text(item["origin"]),
          previousName: nullable(item["previousName"], text),
          left: boolean(item["left"]),
        }
        if (!sessions.some((session) => session.id === teammate.sessionId)) fail(OperationCode.InvalidRequest, "teammate outside the directory")
        teammateIds.add(teammate.id)
        return teammate
      }), (item) => item.id)
      const keyMismatch = sessions.some((session) => session.key !== session.name.toLowerCase())
      if (query.input.session !== null && keyMismatch) fail(OperationCode.InvalidRequest, "directory key")
      const bindings = unique(array(payload["bindings"], (value) => {
        const item = parseObject(value, ["id", "teammateId", "kind", "descriptor"])
        const teammateId = uuid(item["teammateId"])
        if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "binding outside the directory")
        return { id: uuid(item["id"]), teammateId, kind: text(item["kind"]), descriptor: text(item["descriptor"]) }
      }), (item) => item.id)
      const unread = unique(array(payload["unread"], (value) => {
        const item = parseObject(value, ["teammateId", "count"])
        const teammateId = uuid(item["teammateId"])
        if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "unread count outside the directory")
        return { teammateId, count: sequence(item["count"]) }
      }), (item) => item.teammateId)
      result = { queryVersion: 1, op: query.op, kind, data: { sessions, teammates, bindings, unread } }
      break
    }
    case QueryName.LastChat: {
      const payload = parseObject(frame["data"], ["teammate", "active"])
      const data = { teammate: nullable(payload["teammate"], identityView), active: boolean(payload["active"]) }
      result = { queryVersion: 1, op: query.op, kind, data }
      break
    }
  }
  const references = codec.bodyReferences(result)
  if ((kind === "body-refs") !== (references.length > 0)) fail(OperationCode.InvalidRequest, "kind differs from body references")
  return result
}

/** Read-only board queries: one caller-owned read transaction supplies page content and exact snapshot counts. */
export class QueryRepository {
  private readonly tx: BoardTransaction

  constructor(tx: BoardTransaction) {
    this.tx = tx
  }

  /** A query frame; malformed input refuses as an `OperationError`. */
  static parse(value: unknown): QueryV1 {
    return parseQuery(value)
  }

  /** Closed decoding of an observed result for the query that requested it; reuses the retained view decoders. */
  static decode(value: unknown, query: QueryV1): ObservedResultV1 {
    return decodeObserved(value, query)
  }

  snapshot(query: QueryV1, now: string, context: WaitContext | null = null): ObservedResultV1 {
    return querySnapshot(this.tx, query, now, context)
  }
}

function querySnapshot(tx: BoardTransaction, query: QueryV1, now: string, context: WaitContext | null): ObservedResultV1 {
  stamp(now)
  switch (query.op) {
    case QueryName.Peek: return peek(tx, query, now)
    case QueryName.Inbox: return inbox(tx, query, now)
    case QueryName.Status: return status(tx, query)
    case QueryName.Thread: return thread(tx, query)
    case QueryName.Threads: {
      const input = query.input
      const actor = new ViewBuilder(tx).identity(input.actor)
      const data = new ThreadRepository(tx).list({ actorId: actor.teammateId, session: input.session, state: input.state,
        participant: input.participant, poster: input.poster, max: input.max, staleMinutes: input.staleMinutes }, now,
      (candidate) => fitsResult({ queryVersion: 1, op: QueryName.Threads, kind: "snapshot", data: candidate }, query.incarnation, null))
      const output: ObservedResultV1 = { queryVersion: 1, op: QueryName.Threads, kind: "snapshot", data }
      fitResult(output, query.incarnation, null)
      return output
    }
    case QueryName.Notices: {
      const data = new NoticeRepository(tx).notices(query.input, now, WaitRepository.required(context))
      const output: ObservedResultV1 = { queryVersion: 1, op: query.op, kind: "snapshot", data }
      fitResult(output, query.incarnation, null)
      return output
    }
    case QueryName.Directory: return directory(tx, query, now)
    case QueryName.LastChat: return lastChat(tx, query)
  }
}

/** The newest binding of one chat, so a resumed chat can rejoin the teammate it had (see the result type). */
function lastChat(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.LastChat }>): ObservedResultV1 {
  // Only the chat's newest binding counts: an older teammate of a chat that later joined another never comes back.
  const newest = tx
    .select({
      teammateId: runtimeBindings.teammateId,
      sessionId: teammates.sessionId,
      active: runtimeBindings.active,
      createdAt: runtimeBindings.createdAt,
      leftAt: teammates.leftAt,
    })
    .from(runtimeBindings)
    .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
    .where(and(
      eq(runtimeBindings.kind, query.input.kind),
      eq(runtimeBindings.descriptor, query.input.descriptor),
    ))
    .orderBy(desc(runtimeBindings.active), desc(runtimeBindings.createdAt))
    .limit(1)
    .get()

  let matched = newest
  if (matched !== undefined && !matched.active) {
    const newerChatBinding = matched.leftAt !== null
      ? { id: "left" }
      : tx
        .select({ id: runtimeBindings.id })
        .from(runtimeBindings)
        .where(and(
          eq(runtimeBindings.teammateId, matched.teammateId),
          ne(runtimeBindings.kind, RuntimeBindingKind.Tmux),
          gt(runtimeBindings.createdAt, matched.createdAt),
        ))
        .limit(1)
        .get()
    if (newerChatBinding !== undefined) matched = undefined
  }

  const output: ObservedResultV1 = {
    queryVersion: 1,
    op: QueryName.LastChat,
    kind: "snapshot",
    data: {
      teammate: matched === undefined ? null : new ViewBuilder(tx).identity({ sessionId: matched.sessionId, teammateId: matched.teammateId }),
      active: matched?.active ?? false,
    },
  }
  fitResult(output, query.incarnation, null)
  return output
}

function keyOf(row: OrderedMessage): PageKeyV1 {
  return { timestamp: stamp(row.createdAt), seq: sequence(row.seq, Number.MIN_SAFE_INTEGER), messageId: messageId(row.id) }
}

function mailboxSeqExpr(): SQL<number> {
  return sql<number>`coalesce(${receipts.mailboxSeq}, 0)`
}

function afterKeyFilter(cursor: PageKeyV1 | null, latest: boolean, useReceiptSeq: boolean): SQL | undefined {
  if (cursor === null) return undefined
  const compare = latest ? lt : gt
  if (!useReceiptSeq) {
    return or(
      compare(messages.createdAt, cursor.timestamp),
      and(eq(messages.createdAt, cursor.timestamp), compare(messages.id, cursor.messageId)),
    )
  }
  const seqExpr = mailboxSeqExpr()
  return or(
    compare(messages.createdAt, cursor.timestamp),
    and(eq(messages.createdAt, cursor.timestamp), compare(seqExpr, cursor.seq)),
    and(eq(messages.createdAt, cursor.timestamp), eq(seqExpr, cursor.seq), compare(messages.id, cursor.messageId)),
  )
}

function project(tx: BoardTransaction, row: OrderedMessage, headersOnly: boolean, reference = false): MessageViewV1 | MessageHeaderV1 {
  return headersOnly
    ? new ViewBuilder(tx).message(row.id, { header: true })
    : new ViewBuilder(tx).message(row.id, { reference: reference || row.bodyBytes > RESULT_LIMIT })
}

function hasReference(item: MessageViewV1 | MessageHeaderV1): boolean {
  return "body" in item && item.body.kind === "reference"
}

function peek(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.Peek }>, now: string): ObservedResultV1 {
  const input = query.input
  const actor = new ViewBuilder(tx).identity(input.actor)
  if (input.from !== null) new ViewBuilder(tx).identity(input.from)

  const eligibleCondition = NoticeRepository.eligibleReceipt(actor.teammateId, now)
  const filterConditions: SQL[] = [eligibleCondition]
  if (input.from !== null) {
    filterConditions.push(eq(messages.senderId, input.from.teammateId))
  }
  if (input.only !== null) {
    filterConditions.push(input.only.length === 0 ? sql`0` : inArray(messages.id, input.only))
  }
  const selectionWhere = and(...filterConditions)!

  if (input.after !== null) {
    const cursorRow = tx
      .select({
        createdAt: messages.createdAt,
        mailboxSeq: receipts.mailboxSeq,
        senderId: messages.senderId,
      })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(and(eq(receipts.recipientId, actor.teammateId), eq(messages.id, input.after.messageId)))
      .get()
    if (
      cursorRow === undefined
      || cursorRow.createdAt !== input.after.timestamp
      || (cursorRow.mailboxSeq ?? 0) !== input.after.seq
      || (input.from !== null && cursorRow.senderId !== input.from.teammateId)
      || (input.only !== null && !input.only.includes(input.after.messageId))
    ) {
      fail(OperationCode.InvalidRequest, "cursor does not match mailbox selection")
    }
  }

  const traversalFilter = afterKeyFilter(input.after, input.latest, true)
  const pageWhere = traversalFilter === undefined ? selectionWhere : and(selectionWhere, traversalFilter)!

  const unread = sequence(
    tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(eligibleCondition).get()?.total ?? 0,
  )
  const matching = sequence(
    tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(selectionWhere).get()?.total ?? 0,
  )
  const total = sequence(
    tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(pageWhere).get()?.total ?? 0,
  )
  const cancelledRow = tx
    .select({ total: count() })
    .from(receipts)
    .where(and(eq(receipts.recipientId, actor.teammateId), eq(receipts.state, ReceiptState.Cancelled)))
    .get()
  const cancelled = sequence(cancelledRow?.total ?? 0)

  const orderDir = input.latest ? desc : asc
  const seqExpr = mailboxSeqExpr()
  const rows: OrderedMessage[] = tx
    .select({
      id: messages.id,
      createdAt: messages.createdAt,
      mailboxSeq: receipts.mailboxSeq,
      bodyBytes: messages.bodyBytes,
    })
    .from(receipts)
    .innerJoin(messages, eq(messages.id, receipts.messageId))
    .where(pageWhere)
    .orderBy(orderDir(messages.createdAt), orderDir(seqExpr), orderDir(messages.id))
    .limit(input.max)
    .all()
    .map((row) => ({ id: row.id, createdAt: row.createdAt, seq: row.mailboxSeq ?? 0, bodyBytes: row.bodyBytes }))

  const items: PeekItem[] = []
  let last: PageKeyV1 | null = null
  const result = (): ObservedResultV1 => ({
    queryVersion: 1,
    op: QueryName.Peek,
    kind: items.some((item) => hasReference(item.message)) ? "body-refs" : "snapshot",
    data: {
      actor,
      items: input.latest ? items.toReversed() : [...items],
      unread,
      matching,
      remaining: total - items.length,
      cancelled,
      next: total > items.length ? last : null,
    },
  })
  for (const row of rows) {
    const receipt = new ViewBuilder(tx).receipt(row.id, actor.teammateId)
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

function directory(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.Directory }>, now: string): ObservedResultV1 {
  stamp(now)
  const sessionKey = query.input.session === null ? null : query.input.session.toLowerCase()

  const sessionRows = tx
    .select({ id: sessions.id, name: sessions.name, key: sessions.nameKey })
    .from(sessions)
    .where(sessionKey === null ? undefined : eq(sessions.nameKey, sessionKey))
    .orderBy(asc(sessions.nameKey))
    .all()

  const teammateRows = sessionKey === null
    ? tx
      .select({
        id: teammates.id,
        sessionId: teammates.sessionId,
        name: teammates.name,
        key: teammates.nameKey,
        origin: teammates.origin,
        previousName: teammates.previousName,
        leftAt: teammates.leftAt,
      })
      .from(teammates)
      .orderBy(asc(teammates.sessionId), asc(teammates.nameKey))
      .all()
    : tx
      .select({
        id: teammates.id,
        sessionId: teammates.sessionId,
        name: teammates.name,
        key: teammates.nameKey,
        origin: teammates.origin,
        previousName: teammates.previousName,
        leftAt: teammates.leftAt,
      })
      .from(teammates)
      .innerJoin(sessions, eq(sessions.id, teammates.sessionId))
      .where(eq(sessions.nameKey, sessionKey))
      .orderBy(asc(teammates.nameKey))
      .all()

  const allowedIds = new Set(teammateRows.map((teammate) => teammate.id))
  const bindingRows = tx
    .select({
      id: runtimeBindings.id,
      teammateId: runtimeBindings.teammateId,
      kind: runtimeBindings.kind,
      descriptor: runtimeBindings.descriptor,
    })
    .from(runtimeBindings)
    .where(eq(runtimeBindings.active, true))
    .orderBy(asc(runtimeBindings.teammateId))
    .all()
    .filter((binding) => allowedIds.has(binding.teammateId))

  const unreadRows = tx
    .select({ teammateId: receipts.recipientId, total: count() })
    .from(receipts)
    .innerJoin(messages, eq(messages.id, receipts.messageId))
    .where(NoticeRepository.eligibleReceipt(null, now))
    .groupBy(receipts.recipientId)
    .all()
    .filter((row) => allowedIds.has(row.teammateId))

  const output: ObservedResultV1 = {
    queryVersion: 1,
    op: QueryName.Directory,
    kind: "snapshot",
    data: {
      sessions: sessionRows,
      teammates: teammateRows.map((teammate) => ({
        id: teammate.id,
        sessionId: teammate.sessionId,
        name: teammate.name,
        key: teammate.key,
        origin: teammate.origin,
        previousName: teammate.previousName,
        left: teammate.leftAt !== null,
      })),
      bindings: bindingRows,
      unread: unreadRows.map((row) => ({ teammateId: row.teammateId, count: sequence(row.total) })),
    },
  }
  fitResult(output, query.incarnation, null)
  return output
}

function inbox(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.Inbox }>, now: string): ObservedResultV1 {
  const actor = new ViewBuilder(tx).identity(query.input.actor)
  const counts: Record<ReceiptState, number> = { unread: 0, read: 0, acked: 0, cancelled: 0, superseded: 0 }
  const groupedRows = tx
    .select({ state: receipts.state, total: count() })
    .from(receipts)
    .where(eq(receipts.recipientId, actor.teammateId))
    .groupBy(receipts.state)
    .all()
  for (const row of groupedRows) {
    counts[choice(row.state, Object.values(ReceiptState))] = sequence(row.total)
  }
  const eligibleUnread = sequence(
    tx
      .select({ total: count() })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(NoticeRepository.eligibleReceipt(actor.teammateId, now))
      .get()?.total ?? 0,
  )
  const output: ObservedResultV1 = {
    queryVersion: 1,
    op: QueryName.Inbox,
    kind: "snapshot",
    data: { actor, counts, eligibleUnread },
  }
  fitResult(output, query.incarnation, null)
  return output
}

function status(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.Status }>): ObservedResultV1 {
  const targetMessageId = new ThreadRepository(tx).storedId(query.input.messageId) ?? fail(OperationCode.UnknownMessage)
  const header = new ViewBuilder(tx).message(targetMessageId, { header: true })

  if (query.input.afterPosition !== null) {
    const cursorRow = tx
      .select({ position: messageRecipients.position })
      .from(messageRecipients)
      .where(and(
        eq(messageRecipients.messageId, targetMessageId),
        eq(messageRecipients.position, query.input.afterPosition),
      ))
      .get()
    if (cursorRow === undefined) {
      fail(OperationCode.InvalidRequest, "cursor does not match message audience")
    }
  }

  const audienceWhere = query.input.afterPosition === null
    ? eq(messageRecipients.messageId, targetMessageId)
    : and(eq(messageRecipients.messageId, targetMessageId), gt(messageRecipients.position, query.input.afterPosition))!

  const total = sequence(
    tx.select({ total: count() }).from(messageRecipients).where(audienceWhere).get()?.total ?? 0,
  )
  const recipientRows = tx
    .select({
      position: messageRecipients.position,
      teammateId: messageRecipients.teammateId,
      sessionId: teammates.sessionId,
    })
    .from(messageRecipients)
    .innerJoin(teammates, eq(teammates.id, messageRecipients.teammateId))
    .where(audienceWhere)
    .orderBy(asc(messageRecipients.position))
    .limit(query.input.max)
    .all()

  const statusReceipts: StatusItem[] = []
  const result = (): ObservedResultV1 => ({
    queryVersion: 1,
    op: QueryName.Status,
    kind: "snapshot",
    data: {
      message: header,
      receipts: [...statusReceipts],
      remaining: total - statusReceipts.length,
      nextPosition: total > statusReceipts.length ? statusReceipts.at(-1)?.position ?? null : null,
    },
  })
  for (const row of recipientRows) {
    statusReceipts.push({
      position: sequence(row.position),
      recipient: new ViewBuilder(tx).identity({ sessionId: row.sessionId, teammateId: row.teammateId }),
      receipt: new ViewBuilder(tx).receipt(targetMessageId, row.teammateId),
    })
    if (fitsResult(result(), query.incarnation, null)) continue
    statusReceipts.pop()
    if (statusReceipts.length === 0) fail(OperationCode.ResultTooLarge)
    break
  }
  const output = result()
  fitResult(output, query.incarnation, null)
  return output
}

function thread(tx: BoardTransaction, query: Extract<QueryV1, { op: typeof QueryOp.Thread }>): ObservedResultV1 {
  const input = query.input
  const targetId = new ThreadRepository(tx).storedId(input.messageId)
  if (targetId === null) fail(OperationCode.UnknownMessage)

  const messageRow = tx.select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, targetId)).get()
  const resolvedThreadId = messageRow?.threadId ?? targetId
  const rootThread = tx.select({ id: threads.id }).from(threads).where(eq(threads.id, resolvedThreadId)).get()
  if (rootThread === undefined) fail(OperationCode.UnknownMessage)

  const summary = new ThreadRepository(tx).read(rootThread.id)
  if (input.after !== null) {
    const cursorRow = tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.id, input.after.messageId),
        eq(messages.threadId, rootThread.id),
        eq(messages.createdAt, input.after.timestamp),
      ))
      .get()
    if (cursorRow === undefined) {
      fail(OperationCode.InvalidRequest, "cursor does not match thread")
    }
  }

  const cursorFilter = afterKeyFilter(input.after, false, false)
  const threadWhere = cursorFilter === undefined
    ? eq(messages.threadId, rootThread.id)
    : and(eq(messages.threadId, rootThread.id), cursorFilter)!

  const total = sequence(
    tx.select({ total: count() }).from(messages).where(threadWhere).get()?.total ?? 0,
  )
  const rows: OrderedMessage[] = tx
    .select({
      id: messages.id,
      createdAt: messages.createdAt,
      bodyBytes: messages.bodyBytes,
    })
    .from(messages)
    .where(threadWhere)
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(input.max)
    .all()
    .map((row) => ({ id: row.id, createdAt: row.createdAt, seq: 0, bodyBytes: row.bodyBytes }))

  const threadMessages: (MessageViewV1 | MessageHeaderV1)[] = []
  let last: PageKeyV1 | null = null
  const result = (): ObservedResultV1 => ({
    queryVersion: 1,
    op: QueryName.Thread,
    kind: threadMessages.some(hasReference) ? "body-refs" : "snapshot",
    data: {
      ...summary,
      messages: [...threadMessages],
      remaining: total - threadMessages.length,
      next: total > threadMessages.length ? last : null,
    },
  })
  for (const row of rows) {
    const oldLast = last
    const item = project(tx, row, input.headersOnly)
    if (threadMessages.length > 0 && hasReference(item)) break
    threadMessages.push(item)
    last = keyOf(row)
    if (fitsResult(result(), query.incarnation, null)) continue
    if (threadMessages.length === 1 && !input.headersOnly) {
      threadMessages[0] = project(tx, row, false, true)
      fitResult(result(), query.incarnation, null)
      continue
    }
    threadMessages.pop()
    last = oldLast
    if (threadMessages.length === 0) fail(OperationCode.ResultTooLarge)
    break
  }
  const output = result()
  fitResult(output, query.incarnation, null)
  return output
}

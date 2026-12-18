import {
  OperationCode,
  QueryOp,
  REQUEST_LIMIT,
  ReceiptState,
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
} from "@ttt/core"
import {
  anyId,
  array,
  boolean,
  choice,
  fail,
  messageId,
  nameText,
  nullable,
  parseJson,
  parseObject,
  sequence,
  stamp,
  text,
  unique,
  uuid,
} from "@ttt/engine"

import { RequestParser } from "../mailbox/request-parser.ts"
import { ResultCodec } from "../mailbox/result-codec.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { ThreadRepository } from "./thread-repository.ts"

const codec = new ResultCodec()
const { actorRef } = new RequestParser()
const { identityView, receipt: receiptView } = codec

/** Closed wire parser and observed-result decoder for `QueryOp` frames. */
export class QueryCodec {
  parse(value: unknown): QueryV1 {
    if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
    const frame = parseObject(parseJson(value), ["v", "queryVersion", "callId", "incarnation", "op", "input"])
    if (frame["v"] !== 1 || frame["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
    const common = { v: 1, queryVersion: 1, callId: uuid(frame["callId"]), incarnation: uuid(frame["incarnation"]) } as const
    const op = choice(frame["op"], Object.values(QueryOp))
    let query: QueryV1
    switch (op) {
      case QueryOp.Peek: {
        const fields = parseObject(frame["input"], ["actor", "max", "latest", "only", "from", "headersOnly", "after"])
        query = {
          ...common,
          op,
          input: {
            actor: actorRef(fields["actor"]),
            max: sequence(fields["max"], 1, 1000),
            latest: boolean(fields["latest"]),
            only: nullable(fields["only"], (ids) => unique(array(ids, messageId), (id) => id)),
            from: nullable(fields["from"], actorRef),
            headersOnly: boolean(fields["headersOnly"]),
            after: nullable(fields["after"], (item) => this.pageKey(item)),
          },
        }
        break
      }
      case QueryOp.Inbox: {
        const fields = parseObject(frame["input"], ["actor"])
        query = { ...common, op, input: { actor: actorRef(fields["actor"]) } }
        break
      }
      case QueryOp.Status: {
        const fields = parseObject(frame["input"], ["messageId", "max", "afterPosition"])
        query = {
          ...common,
          op,
          input: {
            messageId: anyId(fields["messageId"]),
            max: sequence(fields["max"], 1, 1000),
            afterPosition: nullable(fields["afterPosition"], sequence),
          },
        }
        break
      }
      case QueryOp.Thread: {
        const fields = parseObject(frame["input"], ["messageId", "max", "headersOnly", "after"])
        const after = nullable(fields["after"], (item) => this.pageKey(item))
        if (after !== null && after.seq !== 0) fail(OperationCode.InvalidRequest, "thread cursor sequence must be zero")
        query = {
          ...common,
          op,
          input: {
            messageId: anyId(fields["messageId"]),
            max: sequence(fields["max"], 1, 1000),
            headersOnly: boolean(fields["headersOnly"]),
            after,
          },
        }
        break
      }
      case QueryOp.Threads: {
        const fields = parseObject(frame["input"], ["actor", "session", "state", "participant", "poster", "max", "staleMinutes"])
        query = {
          ...common,
          op,
          input: {
            actor: actorRef(fields["actor"]),
            session: nameText(fields["session"]),
            state: nullable(fields["state"], (item) => choice(item, Object.values(ThreadFilterState))),
            participant: nullable(fields["participant"], nameText),
            poster: nullable(fields["poster"], nameText),
            max: sequence(fields["max"], 1, 1000),
            staleMinutes: sequence(fields["staleMinutes"], 0, 525_600),
          },
        }
        break
      }
      case QueryOp.Notices:
        query = { ...common, op, input: NoticeRepository.parseInput(frame["input"]) }
        break
      case QueryOp.Directory: {
        const fields = parseObject(frame["input"], ["session"])
        query = { ...common, op, input: { session: nullable(fields["session"], nameText) } }
        break
      }
      case QueryOp.LastChat: {
        const fields = parseObject(frame["input"], ["kind", "descriptor"])
        query = { ...common, op, input: { kind: text(fields["kind"]), descriptor: text(fields["descriptor"]) } }
        break
      }
    }
    if (Buffer.byteLength(canonicalJson(query)) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
    return query
  }

  decode(value: unknown, query: QueryV1): ObservedResultV1 {
    const frame = parseObject(parseJson(value), ["queryVersion", "op", "kind", "data"])
    if (frame["queryVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
    const kind = choice(frame["kind"], ["snapshot", "body-refs"])
    if (frame["op"] !== query.op) fail(OperationCode.InvalidRequest, "result op differs from query")

    const actorOf = (raw: unknown, actor: ActorRef): IdentityViewV1 => {
      const view = identityView(raw)
      if (view.sessionId !== actor.sessionId || view.teammateId !== actor.teammateId) {
        fail(OperationCode.InvalidRequest, "result actor differs from query")
      }
      return view
    }
    const view = (headersOnly: boolean) => (raw: unknown): MessageViewV1 | MessageHeaderV1 => (
      headersOnly ? codec.messageHeader(raw) : codec.message(raw)
    )

    let result: ObservedResultV1
    switch (query.op) {
      case QueryOp.Peek: {
        const payload = parseObject(frame["data"], ["actor", "items", "unread", "matching", "remaining", "cancelled", "next"])
        const actor = actorOf(payload["actor"], query.input.actor)
        const items = unique(array(payload["items"], (rawItem) => {
          const item = parseObject(rawItem, ["message", "receipt"])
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
          if (
            fact.state !== ReceiptState.Unread
            || !shown.recipients.some((recipient) => recipient.teammateId === actor.teammateId)
            || (only !== null && !only.includes(shown.messageId))
            || (from !== null && (shown.sender.teammateId !== from.teammateId || shown.sender.sessionId !== from.sessionId))
          ) {
            fail(OperationCode.InvalidRequest, "item outside the requested mailbox selection")
          }
        }
        const keys = items.map((item) => codec.pageKey(item.message, item.receipt.seq ?? 0))
        const data = {
          actor,
          items,
          unread: sequence(payload["unread"]),
          matching: sequence(payload["matching"]),
          remaining: sequence(payload["remaining"]),
          cancelled: sequence(payload["cancelled"]),
          next: nullable(payload["next"], (item) => this.pageKey(item)),
        }
        this.assertPage(keys, after, latest, data.next, data.remaining, latest ? keys[0] : keys.at(-1))
        if (data.matching > data.unread || items.length + data.remaining > data.matching) {
          fail(OperationCode.InvalidRequest, "inconsistent mailbox counts")
        }
        result = { queryVersion: 1, op: query.op, kind, data }
        break
      }
      case QueryOp.Inbox: {
        const payload = parseObject(frame["data"], ["actor", "counts", "eligibleUnread"])
        const countFields = parseObject(payload["counts"], Object.values(ReceiptState))
        const countEntries = Object.values(ReceiptState).map((state) => [state, sequence(countFields[state])])
        const counts = Object.fromEntries(countEntries) as Record<ReceiptState, number>
        const eligibleUnread = sequence(payload["eligibleUnread"])
        if (eligibleUnread > counts.unread) fail(OperationCode.InvalidRequest, "eligible unread exceeds stored unread")
        result = { queryVersion: 1, op: query.op, kind, data: { actor: actorOf(payload["actor"], query.input.actor), counts, eligibleUnread } }
        break
      }
      case QueryOp.Status: {
        const payload = parseObject(frame["data"], ["message", "receipts", "remaining", "nextPosition"])
        const header = codec.messageHeader(payload["message"])
        if (header.messageId !== query.input.messageId && header.ref !== query.input.messageId) {
          fail(OperationCode.InvalidRequest, "result message differs from query")
        }
        const receipts = unique(array(payload["receipts"], (rawItem) => {
          const item = parseObject(rawItem, ["position", "recipient", "receipt"])
          const recipient = identityView(item["recipient"])
          const receipt = nullable(item["receipt"], receiptView)
          const foreign = receipt !== null && (receipt.messageId !== header.messageId || receipt.recipientId !== recipient.teammateId)
          if (foreign) fail(OperationCode.InvalidRequest, "receipt differs from recipient")
          return { position: sequence(item["position"]), recipient, receipt }
        }), (item) => String(item.position))
        if (receipts.length > query.input.max) fail(OperationCode.InvalidRequest, "too many receipts")
        const { afterPosition } = query.input
        let previous = { position: afterPosition ?? -1, index: -1 }
        for (const item of receipts) {
          const index = header.recipients.findIndex((recipient) => (
            recipient.teammateId === item.recipient.teammateId && recipient.sessionId === item.recipient.sessionId
          ))
          if (index <= previous.index || item.position <= previous.position) {
            fail(OperationCode.InvalidRequest, "receipt outside the message audience order")
          }
          previous = { position: item.position, index }
        }
        const remaining = sequence(payload["remaining"])
        const nextPosition = nullable(payload["nextPosition"], sequence)
        if (
          receipts.length + remaining > header.recipients.length
          || (remaining > 0) !== (nextPosition !== null)
          || (nextPosition !== null && nextPosition !== receipts.at(-1)?.position)
        ) {
          fail(OperationCode.InvalidRequest, "inconsistent status continuation")
        }
        result = { queryVersion: 1, op: query.op, kind, data: { message: header, receipts, remaining, nextPosition } }
        break
      }
      case QueryOp.Thread: {
        const summaryFields = ["threadId", "ref", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender"] as const
        const payload = parseObject(frame["data"], [...summaryFields, "messages", "remaining", "next"])
        const messages = unique(array(payload["messages"], view(query.input.headersOnly)), (item) => item.messageId)
        if (messages.length > query.input.max) fail(OperationCode.InvalidRequest, "too many messages")
        const summary = codec.threadSummary(Object.fromEntries(summaryFields.map((field) => [field, payload[field]])))
        const data = {
          ...summary,
          messages,
          remaining: sequence(payload["remaining"]),
          next: nullable(payload["next"], (item) => this.pageKey(item)),
        }
        if (messages.some((item) => item.threadId !== data.threadId || item.creatorSessionId !== data.creatorSessionId)) {
          fail(OperationCode.InvalidRequest, "message outside the thread")
        }
        const keys = messages.map((item) => codec.pageKey(item, 0))
        this.assertPage(keys, query.input.after, false, data.next, data.remaining, keys.at(-1))
        result = { queryVersion: 1, op: query.op, kind, data }
        break
      }
      case QueryOp.Threads: {
        const data = ThreadRepository.decodeList(frame["data"])
        if (data.threads.length > query.input.max) fail(OperationCode.InvalidRequest, "too many threads")
        result = { queryVersion: 1, op: query.op, kind, data }
        break
      }
      case QueryOp.Notices:
        result = { queryVersion: 1, op: query.op, kind, data: NoticeRepository.decode(frame["data"], query.input) }
        break
      case QueryOp.Directory: {
        const payload = parseObject(frame["data"], ["sessions", "teammates", "bindings", "unread"])
        const sessions = unique(array(payload["sessions"], (rawItem) => {
          const item = parseObject(rawItem, ["id", "name", "key"])
          return { id: uuid(item["id"]), name: text(item["name"]), key: text(item["key"]) }
        }), (item) => item.id)
        const teammateIds = new Set<string>()
        const teammates = unique(array(payload["teammates"], (rawItem) => {
          const item = parseObject(rawItem, ["id", "sessionId", "name", "key", "origin", "previousName", "left"])
          const teammate = {
            id: uuid(item["id"]),
            sessionId: uuid(item["sessionId"]),
            name: text(item["name"]),
            key: text(item["key"]),
            origin: text(item["origin"]),
            previousName: nullable(item["previousName"], text),
            left: boolean(item["left"]),
          }
          if (!sessions.some((session) => session.id === teammate.sessionId)) {
            fail(OperationCode.InvalidRequest, "teammate outside the directory")
          }
          teammateIds.add(teammate.id)
          return teammate
        }), (item) => item.id)
        const keyMismatch = sessions.some((session) => session.key !== session.name.toLowerCase())
        if (query.input.session !== null && keyMismatch) fail(OperationCode.InvalidRequest, "directory key")
        const bindings = unique(array(payload["bindings"], (rawItem) => {
          const item = parseObject(rawItem, ["id", "teammateId", "kind", "descriptor"])
          const teammateId = uuid(item["teammateId"])
          if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "binding outside the directory")
          return { id: uuid(item["id"]), teammateId, kind: text(item["kind"]), descriptor: text(item["descriptor"]) }
        }), (item) => item.id)
        const unread = unique(array(payload["unread"], (rawItem) => {
          const item = parseObject(rawItem, ["teammateId", "count"])
          const teammateId = uuid(item["teammateId"])
          if (!teammateIds.has(teammateId)) fail(OperationCode.InvalidRequest, "unread count outside the directory")
          return { teammateId, count: sequence(item["count"]) }
        }), (item) => item.teammateId)
        result = { queryVersion: 1, op: query.op, kind, data: { sessions, teammates, bindings, unread } }
        break
      }
      case QueryOp.LastChat: {
        const payload = parseObject(frame["data"], ["teammate", "active"])
        const data = { teammate: nullable(payload["teammate"], identityView), active: boolean(payload["active"]) }
        result = { queryVersion: 1, op: query.op, kind, data }
        break
      }
    }
    const references = codec.bodyReferences(result)
    if ((kind === "body-refs") !== (references.length > 0)) {
      fail(OperationCode.InvalidRequest, "kind differs from body references")
    }
    return result
  }

  private pageKey(value: unknown): PageKeyV1 {
    const fields = parseObject(value, ["timestamp", "seq", "messageId"])
    return {
      timestamp: stamp(fields["timestamp"]),
      seq: sequence(fields["seq"], Number.MIN_SAFE_INTEGER),
      messageId: messageId(fields["messageId"]),
    }
  }

  private assertPage(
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
}

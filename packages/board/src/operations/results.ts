import { BULK_LIMIT, MessageKind, MessagePriority, OperationCode, OperationError, ReceiptState, canonicalJson } from "@ttt/core"
import type { BodyV1, BulkCursorV1, IdentityViewV1, MessageHeaderV1, MessageViewV1, PageKeyV1, ReceiptViewV1, RequestV1, RetainedResultV1, SessionViewV1, ThreadSummaryV1, WaitDeadlineV1 } from "@ttt/core"
import { anyId, array, boolean, choice, digest, fail, messageId, nullable, optional, parseJson, parseObject, sequence, stamp, text, unique, uuid } from "@ttt/engine"
import { actorRef, audit } from "./boundary.ts"
import { bodyReferences } from "./views.ts"

export function identityView(value: unknown): IdentityViewV1 {
  const o = parseObject(value, ["sessionId", "teammateId", "session", "teammate"])
  const ref = actorRef({ sessionId: o["sessionId"], teammateId: o["teammateId"] })
  return { ...ref, session: text(o["session"]), teammate: text(o["teammate"]) }
}

function sessionView(value: unknown): SessionViewV1 {
  const o = parseObject(value, ["id", "name"])
  return { id: uuid(o["id"]), name: text(o["name"]) }
}

function bodyView(value: unknown): BodyV1 {
  if (typeof value !== "object" || value === null) fail(OperationCode.InvalidRequest)
  const kind = (value as Record<string, unknown>)["kind"]
  if (kind === "inline") {
    const o = parseObject(value, ["kind", "text"])
    return { kind, text: text(o["text"]) }
  }
  const o = parseObject(value, ["kind", "messageId", "bytes", "sha256"])
  if (kind !== "reference") fail(OperationCode.InvalidRequest)
  return { kind, messageId: messageId(o["messageId"]), bytes: sequence(o["bytes"]), sha256: digest(o["sha256"]) }
}

const MESSAGE_FIELDS = ["messageId", "threadId", "creatorSessionId", "sender", "recipients", "timestamp", "kind", "priority", "replyExpected", "inReplyTo", "subject", "replaceKey", "expiresAt"] as const

/** The v0.2.4 short-ID fields: all three or none (results retained before). */
function shortFields(value: unknown): string[] {
  return optional(value, "ref").length === 0 ? [] : ["ref", "threadRef", "threadName"]
}

function messageFields(o: Record<string, unknown>): Omit<MessageViewV1, "body"> {
  const short = Object.hasOwn(o, "ref") ? { ref: nullable(o["ref"], text), threadRef: nullable(o["threadRef"], text), threadName: nullable(o["threadName"], text) } : {}
  return {
    ...short,
    messageId: messageId(o["messageId"]), threadId: messageId(o["threadId"]), creatorSessionId: nullable(o["creatorSessionId"], uuid),
    sender: identityView(o["sender"]), recipients: unique(array(o["recipients"], identityView), (i) => i.teammateId), timestamp: stamp(o["timestamp"]),
    kind: choice(o["kind"], Object.values(MessageKind)), priority: choice(o["priority"], Object.values(MessagePriority)), replyExpected: boolean(o["replyExpected"]),
    inReplyTo: nullable(o["inReplyTo"], text), subject: nullable(o["subject"], text), replaceKey: nullable(o["replaceKey"], text),
    expiresAt: nullable(o["expiresAt"], stamp),
  }
}

export function message(value: unknown): MessageViewV1 {
  const o = parseObject(value, [...MESSAGE_FIELDS, ...shortFields(value), "body"])
  const result: MessageViewV1 = { ...messageFields(o), body: bodyView(o["body"]) }
  if (result.body.kind === "reference" && result.body.messageId !== result.messageId) fail(OperationCode.InvalidRequest)
  return result
}

export function messageHeader(value: unknown): MessageHeaderV1 {
  const o = parseObject(value, [...MESSAGE_FIELDS, ...shortFields(value), "preview", "previewTruncated"])
  return { ...messageFields(o), preview: text(o["preview"]), previewTruncated: boolean(o["previewTruncated"]) }
}

export function decodeThreadSummary(value: unknown): ThreadSummaryV1 {
  const o = parseObject(value, ["threadId", "ref", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender"])
  return {
    threadId: messageId(o["threadId"]), ref: nullable(o["ref"], text), creatorSessionId: nullable(o["creatorSessionId"], uuid), subject: nullable(o["subject"], text),
    state: choice(o["state"], ["open", "closed"]), closedAt: nullable(o["closedAt"], stamp),
    closedBy: nullable(o["closedBy"], identityView), rootSender: nullable(o["rootSender"], identityView),
  }
}

export function receipt(value: unknown): ReceiptViewV1 {
  const o = parseObject(value, ["messageId", "recipientId", "seq", "state", "enqueuedAt", "notifiedAt", "readAt", "readBy", "ackedAt", "ackedBy", "ackNote", "cancelledAt", "cancelledBy", "supersededAt", "supersededBy"])
  return {
    messageId: messageId(o["messageId"]), recipientId: uuid(o["recipientId"]), seq: nullable(o["seq"], (v) => sequence(v, Number.MIN_SAFE_INTEGER)),
    state: choice(o["state"], Object.values(ReceiptState)), enqueuedAt: stamp(o["enqueuedAt"]), notifiedAt: nullable(o["notifiedAt"], stamp),
    readAt: nullable(o["readAt"], stamp), readBy: audit(o["readBy"]), ackedAt: nullable(o["ackedAt"], stamp), ackedBy: audit(o["ackedBy"]),
    ackNote: nullable(o["ackNote"], text), cancelledAt: nullable(o["cancelledAt"], stamp), cancelledBy: audit(o["cancelledBy"]),
    supersededAt: nullable(o["supersededAt"], stamp), supersededBy: nullable(o["supersededBy"], text),
  }
}

function cursor(value: unknown, cancel: false): BulkCursorV1<number> | null
function cursor(value: unknown, cancel: true): BulkCursorV1<{ storeSeq: number; position: number }> | null
function cursor(value: unknown, cancel: boolean): BulkCursorV1 | null {
  if (value === null) return null
  const o = parseObject(value, ["rootRequestId", "upper", "after"])
  const upper = sequence(o["upper"])
  if (!cancel) return { rootRequestId: uuid(o["rootRequestId"]), upper, after: sequence(o["after"], 1, upper) }
  const after = parseObject(o["after"], ["storeSeq", "position"])
  return { rootRequestId: uuid(o["rootRequestId"]), upper, after: { storeSeq: sequence(after["storeSeq"], 1, upper), position: sequence(after["position"]) } }
}

function waitDeadline(value: unknown): WaitDeadlineV1 {
  const o = parseObject(value, ["bootId", "uptimeMs", "wallMs"])
  return { bootId: text(o["bootId"]), uptimeMs: sequence(o["uptimeMs"]), wallMs: sequence(o["wallMs"]) }
}

function decode(value: unknown): RetainedResultV1 {
  const o = parseObject(parseJson(value), ["resultVersion", "op", "kind", "data"])
  if (o["resultVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const kind = choice(o["kind"], ["snapshot", "body-refs"])
  const op = choice(o["op"], ["send", "reply", "broadcast", "read", "ack", "ack-all", "cancel", "wait", "wait-claim", "wait-finish", "register", "join", "leave", "rename", "session-create", "session-rename", "warnings", "thread-update"])
  switch (op) {
    case "thread-update": {
      const d = parseObject(o["data"], ["thread", "changed"])
      return { resultVersion: 1, op, kind, data: { thread: decodeThreadSummary(d["thread"]), changed: boolean(d["changed"]) } }
    }
    case "register": {
      const d = parseObject(o["data"], ["actor"])
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]) } }
    }
    case "join": {
      const d = parseObject(o["data"], ["actor", "bindingId", "changed", "handoff"])
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), bindingId: uuid(d["bindingId"]), changed: boolean(d["changed"]), handoff: nullable(d["handoff"], text) } }
    }
    case "leave": {
      const d = parseObject(o["data"], ["actor", "panes", "changed"])
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), panes: array(d["panes"], text), changed: boolean(d["changed"]) } }
    }
    case "rename": {
      const d = parseObject(o["data"], ["actor", "previousName", "changed"])
      if (typeof d["changed"] !== "boolean") fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), previousName: nullable(d["previousName"], text), changed: d["changed"] } }
    }
    case "session-create": {
      const d = parseObject(o["data"], ["session", "changed"])
      return { resultVersion: 1, op, kind, data: { session: sessionView(d["session"]), changed: boolean(d["changed"]) } }
    }
    case "session-rename": {
      const d = parseObject(o["data"], ["session", "previous", "tmux", "changed"])
      const tmux = nullable(d["tmux"], (value) => {
        const t = parseObject(value, ["socketPath", "sessionId"])
        return { socketPath: text(t["socketPath"]), sessionId: text(t["sessionId"]) }
      })
      return { resultVersion: 1, op, kind, data: { session: sessionView(d["session"]), previous: text(d["previous"]), tmux, changed: boolean(d["changed"]) } }
    }
    case "warnings": {
      const d = parseObject(o["data"], ["actor", "warnings"])
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), warnings: array(d["warnings"], (item) => {
        const w = parseObject(item, ["messageId", "recipient"])
        return { messageId: anyId(w["messageId"]), recipient: identityView(w["recipient"]) }
      }) } }
    }
    case "wait": {
      const d = parseObject(o["data"], ["actor", "waitId", "outcome", "policy", "durationMs", "deadline", "emptyStreak"])
      const outcome = choice(d["outcome"], ["waiting", "idle-exit"])
      const deadline = nullable(d["deadline"], waitDeadline)
      if ((outcome === "waiting") !== (deadline !== null)) fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), waitId: uuid(d["waitId"]), outcome, policy: choice(d["policy"], ["default", "explicit"]),
        durationMs: sequence(d["durationMs"], 1), deadline, emptyStreak: sequence(d["emptyStreak"]) } }
    }
    case "wait-claim": case "wait-finish": {
      const d = parseObject(o["data"], ["actor", "waitId", "state", "generation", "arrivalRequestId", "reason"])
      const state = choice(d["state"], ["active", "arrived", "timed-out", "interrupted"])
      const arrivalRequestId = nullable(d["arrivalRequestId"], uuid)
      const reason = nullable(d["reason"], text)
      if ((state === "arrived") !== (arrivalRequestId !== null) || reason !== null && state !== "interrupted") fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), waitId: uuid(d["waitId"]), state, generation: sequence(d["generation"]), arrivalRequestId, reason } }
    }
    case "send": case "reply": case "broadcast": {
      const raw = o["data"]
      const hasWait = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "wait")
      const d = parseObject(raw, ["message", "receipts", "replaced", ...(hasWait ? ["wait"] : [])])
      const msg = message(d["message"])
      const list = unique(array(d["receipts"], receipt), (r) => r.recipientId)
      if (msg.kind !== (op === "send" ? "message" : op) || list.length !== msg.recipients.length || list.some((r, i) => r.messageId !== msg.messageId || r.recipientId !== msg.recipients[i]?.teammateId || r.state !== "unread")) fail(OperationCode.InvalidRequest)
      const replaced = unique(array(d["replaced"], (v) => {
        const ref = parseObject(v, ["messageId", "recipientId"])
        return { messageId: messageId(ref["messageId"]), recipientId: uuid(ref["recipientId"]) }
      }), (r) => `${r.messageId}/${r.recipientId}`)
      if (!hasWait) return { resultVersion: 1, op, kind, data: { message: msg, receipts: list, replaced } }
      const w = parseObject(d["wait"], ["waitId", "durationMs", "deadline"])
      return { resultVersion: 1, op, kind, data: { message: msg, receipts: list, replaced, wait: { waitId: uuid(w["waitId"]), durationMs: sequence(w["durationMs"], 1), deadline: waitDeadline(w["deadline"]) } } }
    }
    case "read": {
      const d = parseObject(o["data"], ["actor", "items", "empty", "remaining", "cancelled", "selection"])
      const actor = identityView(d["actor"])
      const items = unique(array(d["items"], (v) => {
        const item = parseObject(v, ["message", "receipt"])
        const msg = message(item["message"])
        const r = receipt(item["receipt"])
        if (r.messageId !== msg.messageId || r.recipientId !== actor.teammateId || r.state !== "read" || r.readAt === null || !msg.recipients.some((recipient) => recipient.teammateId === actor.teammateId)) fail(OperationCode.InvalidRequest)
        return { message: msg, receipt: r }
      }), (item) => item.message.messageId)
      const empty = boolean(d["empty"])
      if (empty !== (items.length === 0) || !chronological(items.map((item) => key(item.message, item.receipt.seq ?? 0)))) fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor, items, empty, remaining: sequence(d["remaining"]), cancelled: sequence(d["cancelled"]), selection: choice(d["selection"], ["oldest", "latest"]) } }
    }
    case "ack": {
      const d = parseObject(o["data"], ["receipt"])
      const r = receipt(d["receipt"])
      if (r.state !== "acked") fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { receipt: r } }
    }
    case "ack-all": {
      // Results retained before v0.2.3 have no `skipped` list.
      const d = parseObject(o["data"], ["actor", "receipts", ...optional(o["data"], "skipped"), "cursor"])
      const actor = identityView(d["actor"])
      const list = unique(array(d["receipts"], receipt), (r) => r.messageId)
      // An absent list stays absent so a retained result re-encodes to its stored bytes.
      const skipped = d["skipped"] === undefined ? {} : { skipped: unique(array(d["skipped"], messageId), (id) => id) }
      if (list.length > BULK_LIMIT || (skipped.skipped?.length ?? 0) > BULK_LIMIT || list.some((r) => r.recipientId !== actor.teammateId || r.state !== "acked")) fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor, receipts: list, ...skipped, cursor: cursor(d["cursor"], false) } }
    }
    case "cancel": {
      const d = parseObject(o["data"], ["actor", "items", "cursor"])
      const items = unique(array(d["items"], (v) => {
        const item = parseObject(v, ["messageId", "recipientId", "state", "changed"])
        const state = choice(item["state"], ["cancelled", "read", "acked", "superseded", "missing"])
        const changed = boolean(item["changed"])
        if (changed && state !== "cancelled") fail(OperationCode.InvalidRequest)
        return { messageId: messageId(item["messageId"]), recipientId: uuid(item["recipientId"]), state, changed }
      }), (r) => `${r.messageId}/${r.recipientId}`)
      if (items.length > BULK_LIMIT) fail(OperationCode.InvalidRequest)
      return { resultVersion: 1, op, kind, data: { actor: identityView(d["actor"]), items, cursor: cursor(d["cursor"], true) } }
    }
  }
}

/** Read/peek order key: timestamp, coalesced recipient sequence, message ID. */
export function key(message: { timestamp: string; messageId: string }, seq: number): PageKeyV1 {
  return { timestamp: message.timestamp, seq, messageId: message.messageId }
}
/** True when `a` sorts strictly before `b` in that order. */
export function before(a: PageKeyV1, b: PageKeyV1): boolean {
  return a.timestamp < b.timestamp || a.timestamp === b.timestamp && (a.seq < b.seq || a.seq === b.seq && a.messageId < b.messageId)
}
/** Strictly increasing chronological order, as every rendered read/peek/thread page is. */
export function chronological(keys: PageKeyV1[]): boolean {
  return keys.every((item, index) => index === 0 || before(keys[index - 1]!, item))
}

function incompatible(error: unknown): never {
  if (error instanceof OperationError && error.code === OperationCode.IncompatibleResult) throw error
  throw new OperationError(OperationCode.IncompatibleResult, "invalid retained result", { cause: error })
}

/** Closed shape and kind/reference agreement, for result-only lookup without the original request. */
export function decodeRetained(value: unknown): RetainedResultV1 {
  try {
    const result = decode(value)
    const references = bodyReferences(result)
    if (result.kind === "body-refs" ? result.op !== "read" || references.length === 0 : references.length !== 0) fail(OperationCode.InvalidRequest)
    return result
  } catch(error) { return incompatible(error) }
}

/** Decode retained historical data; never reapply fresh-write timestamp rules to imported ACK facts. */
export function decodeResult(value: unknown, request: RequestV1, committedAt: string): RetainedResultV1 {
  try {
    const result = decodeRetained(value)
    if (result.op !== request.op) fail(OperationCode.InvalidRequest)
    const actor = request.input.actor
    const sameActor = (view: IdentityViewV1): boolean => view.teammateId === actor.teammateId && view.sessionId === actor.sessionId
    switch (result.op) {
      case "send": case "reply": case "broadcast": {
        if (request.op !== "send" && request.op !== "reply" && request.op !== "broadcast") fail(OperationCode.InvalidRequest)
        const msg = result.data.message
        if (!sameActor(msg.sender) || canonicalJson(msg.recipients.map(({ sessionId, teammateId }) => ({ sessionId, teammateId }))) !== canonicalJson(request.input.targets)
          || msg.body.kind !== "inline" || msg.body.text !== request.input.body || msg.priority !== request.input.priority || msg.replyExpected !== request.input.replyExpected || msg.replaceKey !== request.input.replaceKey) fail(OperationCode.InvalidRequest)
        const expires = request.input.ttlSeconds === null ? null : new Date(new Date(committedAt).getTime() + request.input.ttlSeconds * 1000).toISOString()
        if (msg.timestamp !== committedAt || msg.expiresAt !== expires || result.data.receipts.some((r) => r.enqueuedAt !== committedAt || r.seq === null || r.seq < 1
          || r.readAt !== null || r.readBy !== null || r.ackedAt !== null || r.ackedBy !== null || r.ackNote !== null || r.cancelledAt !== null || r.cancelledBy !== null
          || r.supersededAt !== null || r.supersededBy !== null || r.notifiedAt !== null)) fail(OperationCode.InvalidRequest)
        const wait = result.data.wait
        if (request.input.wait === undefined ? wait !== undefined : wait?.waitId !== request.input.wait.waitId || wait.durationMs !== request.input.wait.seconds * 1000) fail(OperationCode.InvalidRequest)
        if (request.op === "reply") { if (msg.inReplyTo !== request.input.inReplyTo) fail(OperationCode.InvalidRequest) }
        else if (msg.subject !== request.input.subject || msg.inReplyTo !== null
          || request.input.thread === undefined && (msg.threadId !== msg.messageId || msg.creatorSessionId !== actor.sessionId)
          || request.input.thread !== undefined && request.input.thread !== "reuse" && msg.threadId !== request.input.thread) fail(OperationCode.InvalidRequest)
        break
      }
      case "read": {
        if (request.op !== "read" || !sameActor(result.data.actor) || result.data.items.length > request.input.max || result.data.selection !== (request.input.latest ? "latest" : "oldest")
          || request.input.only !== null && result.data.items.some((item) => !request.input.only!.includes(item.message.messageId))) fail(OperationCode.InvalidRequest)
        for (const item of result.data.items) {
          if (item.receipt.readAt !== committedAt || canonicalJson(item.receipt.readBy) !== canonicalJson(request.input.audit)
            || item.message.expiresAt !== null && item.message.expiresAt <= committedAt) fail(OperationCode.InvalidRequest)
        }
        break
      }
      case "ack":
        if (request.op !== "ack" || result.data.receipt.messageId !== request.input.messageId || result.data.receipt.recipientId !== actor.teammateId) fail(OperationCode.InvalidRequest)
        break
      case "wait": {
        if (request.op !== "wait" || !sameActor(result.data.actor) || result.data.waitId !== request.input.waitId
          || result.data.policy !== (request.input.timeoutSeconds === null ? "default" : "explicit")
          || request.input.timeoutSeconds !== null && result.data.durationMs !== request.input.timeoutSeconds * 1000) fail(OperationCode.InvalidRequest)
        break
      }
      case "register":
        if (!sameActor(result.data.actor)) fail(OperationCode.InvalidRequest)
        break
      case "join":
        if (request.op !== "join" || result.data.actor.session.toLowerCase() !== request.input.session.toLowerCase()
          || result.data.actor.teammate.toLowerCase() !== request.input.teammate.toLowerCase()) fail(OperationCode.InvalidRequest)
        break
      case "leave":
        if (request.op !== "leave" || !sameActor(result.data.actor)) fail(OperationCode.InvalidRequest)
        break
      case "thread-update":
        if (request.op !== "thread-update"
          || request.input.action === "title" && result.data.thread.subject !== request.input.title
          || request.input.action === "close" && result.data.thread.state !== "closed"
          || request.input.action === "reopen" && result.data.thread.state !== "open") fail(OperationCode.InvalidRequest)
        break
      case "rename":
        if (request.op !== "rename" || !sameActor(result.data.actor) || result.data.actor.teammate !== request.input.name) fail(OperationCode.InvalidRequest)
        break
      case "session-create":
        if (request.op !== "session-create") fail(OperationCode.InvalidRequest)
        break
      case "session-rename":
        if (request.op !== "session-rename" || result.data.session.name !== request.input.to) fail(OperationCode.InvalidRequest)
        break
      case "warnings":
        if (request.op !== "warnings" || !sameActor(result.data.actor) || result.data.warnings.length > BULK_LIMIT) fail(OperationCode.InvalidRequest)
        break
      case "wait-claim": case "wait-finish":
        if (request.op !== result.op || !sameActor(result.data.actor) || result.data.waitId !== request.input.waitId) fail(OperationCode.InvalidRequest)
        break
      case "ack-all": case "cancel":
        if (!sameActor(result.data.actor)) fail(OperationCode.InvalidRequest)
        if (result.data.cursor !== null && request.op === result.op && request.input.previousRequestId === null && result.data.cursor.rootRequestId !== request.requestId) fail(OperationCode.InvalidRequest)
        break
    }
    return result
  } catch(error) { return incompatible(error) }
}

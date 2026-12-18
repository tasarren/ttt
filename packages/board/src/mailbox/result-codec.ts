import {
  BULK_LIMIT,
  FRAME_UUID,
  MessageKind,
  MessagePriority,
  OperationCode,
  OperationError,
  RESULT_LIMIT,
  ReceiptState,
  RequestOp,
  canonicalJson,
} from "@ttt/core"
import type {
  BodyReferenceV1,
  BodyV1,
  BulkCursorV1,
  IdentityViewV1,
  MessageHeaderV1,
  MessageViewV1,
  PageKeyV1,
  ReceiptViewV1,
  RequestV1,
  RetainedResultV1,
  SessionViewV1,
  ThreadSummaryV1,
  WaitDeadlineV1,
  WaitViewV1,
} from "@ttt/core"
import {
  anyId,
  array,
  boolean,
  choice,
  digest,
  fail,
  messageId,
  nullable,
  optional,
  parseJson,
  parseObject,
  sequence,
  stamp,
  text,
  unique,
  uuid,
} from "@ttt/engine"

import { RequestParser } from "./request-parser.ts"

const MESSAGE_FIELDS = [
  "messageId", "threadId", "creatorSessionId", "sender", "recipients", "timestamp", "kind", "priority", "replyExpected", "inReplyTo", "subject",
  "replaceKey", "expiresAt",
] as const

const RECEIPT_FIELDS = [
  "messageId", "recipientId", "seq", "state", "enqueuedAt", "notifiedAt", "readAt", "readBy", "ackedAt", "ackedBy", "ackNote", "cancelledAt",
  "cancelledBy", "supersededAt", "supersededBy",
] as const

const parser = new RequestParser()

type CancelCursor = BulkCursorV1<{ storeSeq: number; position: number }>
type SendResult = Extract<RetainedResultV1, { op: "send" | "reply" | "broadcast" }>
type ReadResult = Extract<RetainedResultV1, { op: "read" }>

/**
 * Closed decoding and encoding rules for retained results and the views inside them. Every decoder refuses unknown
 * fields and wrong types; a retained result also has to agree with the request that produced it.
 */
export class ResultCodec {
  // Arrow properties: these decoders are passed as callbacks to `nullable`/`array`.
  readonly identityView = (value: unknown): IdentityViewV1 => {
    const fields = parseObject(value, ["sessionId", "teammateId", "session", "teammate"])
    const ref = parser.actorRef({ sessionId: fields["sessionId"], teammateId: fields["teammateId"] })
    return { ...ref, session: text(fields["session"]), teammate: text(fields["teammate"]) }
  }

  message(value: unknown): MessageViewV1 {
    const fields = parseObject(value, [...MESSAGE_FIELDS, ...this.shortFields(value), "body"])
    const result: MessageViewV1 = { ...this.messageFields(fields), body: this.bodyView(fields["body"]) }
    if (result.body.kind === "reference" && result.body.messageId !== result.messageId) fail(OperationCode.InvalidRequest)
    return result
  }

  messageHeader(value: unknown): MessageHeaderV1 {
    const fields = parseObject(value, [...MESSAGE_FIELDS, ...this.shortFields(value), "preview", "previewTruncated"])
    return { ...this.messageFields(fields), preview: text(fields["preview"]), previewTruncated: boolean(fields["previewTruncated"]) }
  }

  threadSummary(value: unknown): ThreadSummaryV1 {
    const fields = parseObject(value, ["threadId", "ref", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender"])
    return {
      threadId: messageId(fields["threadId"]),
      ref: nullable(fields["ref"], text),
      creatorSessionId: nullable(fields["creatorSessionId"], uuid),
      subject: nullable(fields["subject"], text),
      state: choice(fields["state"], ["open", "closed"]),
      closedAt: nullable(fields["closedAt"], stamp),
      closedBy: nullable(fields["closedBy"], this.identityView),
      rootSender: nullable(fields["rootSender"], this.identityView),
    }
  }

  readonly receipt = (value: unknown): ReceiptViewV1 => {
    const fields = parseObject(value, RECEIPT_FIELDS)
    return {
      messageId: messageId(fields["messageId"]),
      recipientId: uuid(fields["recipientId"]),
      seq: nullable(fields["seq"], (seq) => sequence(seq, Number.MIN_SAFE_INTEGER)),
      state: choice(fields["state"], Object.values(ReceiptState)),
      enqueuedAt: stamp(fields["enqueuedAt"]),
      notifiedAt: nullable(fields["notifiedAt"], stamp),
      readAt: nullable(fields["readAt"], stamp),
      readBy: parser.audit(fields["readBy"]),
      ackedAt: nullable(fields["ackedAt"], stamp),
      ackedBy: parser.audit(fields["ackedBy"]),
      ackNote: nullable(fields["ackNote"], text),
      cancelledAt: nullable(fields["cancelledAt"], stamp),
      cancelledBy: parser.audit(fields["cancelledBy"]),
      supersededAt: nullable(fields["supersededAt"], stamp),
      supersededBy: nullable(fields["supersededBy"], text),
    }
  }

  /** Read/peek order key: timestamp, coalesced recipient sequence, message ID. */
  pageKey(message: { timestamp: string; messageId: string }, seq: number): PageKeyV1 {
    return { timestamp: message.timestamp, seq, messageId: message.messageId }
  }

  /** True when `earlier` sorts strictly before `later` in page-key order. */
  before(earlier: PageKeyV1, later: PageKeyV1): boolean {
    if (earlier.timestamp !== later.timestamp) return earlier.timestamp < later.timestamp
    if (earlier.seq !== later.seq) return earlier.seq < later.seq
    return earlier.messageId < later.messageId
  }

  /** Strictly increasing chronological order, as every rendered read/peek/thread page is. */
  chronological(keys: PageKeyV1[]): boolean {
    return keys.every((item, index) => index === 0 || this.before(keys[index - 1]!, item))
  }

  /** Every body reference inside a result, in document order. */
  bodyReferences(value: unknown): BodyReferenceV1[] {
    const found: BodyReferenceV1[] = []
    const visit = (item: unknown): void => {
      if (typeof item !== "object" || item === null) return
      if (Array.isArray(item)) {
        for (const child of item) visit(child)
        return
      }
      const fields = item as Record<string, unknown>
      const { kind, messageId: id, bytes, sha256 } = fields
      if (kind === "reference" && typeof id === "string" && typeof bytes === "number" && typeof sha256 === "string") {
        found.push({ kind: "reference", messageId: id, bytes, sha256 })
        return
      }
      for (const child of Object.values(fields)) visit(child)
    }
    visit(value)
    return found
  }

  /** Reserve all response-only fields at their maximum encoding before any domain effects commit. */
  fits(result: unknown, incarnation: string, requestId: string | null, bulk = false): boolean {
    const references = this.bodyReferences(result)
    const header = { v: 1, callId: FRAME_UUID, requestId, incarnation, outcome: "committed" }
    const fitsFrame = (frame: unknown): boolean => Buffer.byteLength(canonicalJson(frame)) + 1 <= RESULT_LIMIT
    if (references.length === 0) return fitsFrame({ ...header, kind: "result", result, nextRequestId: bulk ? FRAME_UUID : null })
    const stream = { v: 1, callId: FRAME_UUID, requestId, incarnation, streamId: FRAME_UUID, metadataSha256: "0".repeat(64) }
    const bodies = references.map(({ messageId: id, bytes, sha256 }) => ({ messageId: id, bytes, sha256 }))
    return fitsFrame({ ...stream, outcome: "committed", kind: "result-start", result }) && fitsFrame({ ...stream, kind: "result-end", bodies })
  }

  requireFit(result: unknown, incarnation: string, requestId: string | null, bulk = false): void {
    if (!this.fits(result, incarnation, requestId, bulk)) fail(OperationCode.ResultTooLarge)
  }

  /** Closed shape and kind/reference agreement, for result-only lookup without the original request. */
  decodeRetained(value: unknown): RetainedResultV1 {
    try {
      const result = this.decode(value)
      const references = this.bodyReferences(result)
      const referencesAgree = result.kind === "body-refs"
        ? result.op === RequestOp.Read && references.length > 0
        : references.length === 0
      if (!referencesAgree) fail(OperationCode.InvalidRequest)
      return result
    } catch(error) {
      return this.incompatible(error)
    }
  }

  /** Decode retained historical data; never reapply fresh-write timestamp rules to imported ACK facts. */
  decodeResult(value: unknown, request: RequestV1, committedAt: string): RetainedResultV1 {
    try {
      const result = this.decodeRetained(value)
      if (result.op !== request.op) fail(OperationCode.InvalidRequest)
      if (!this.agrees(result, request, committedAt)) fail(OperationCode.InvalidRequest)
      return result
    } catch(error) {
      return this.incompatible(error)
    }
  }

  private incompatible(error: unknown): never {
    if (error instanceof OperationError && error.code === OperationCode.IncompatibleResult) throw error
    throw new OperationError(OperationCode.IncompatibleResult, "invalid retained result", { cause: error })
  }

  private sessionView(value: unknown): SessionViewV1 {
    const fields = parseObject(value, ["id", "name"])
    return { id: uuid(fields["id"]), name: text(fields["name"]) }
  }

  private bodyView(value: unknown): BodyV1 {
    if (typeof value !== "object" || value === null) fail(OperationCode.InvalidRequest)
    const kind = (value as Record<string, unknown>)["kind"]
    if (kind === "inline") {
      const fields = parseObject(value, ["kind", "text"])
      return { kind, text: text(fields["text"]) }
    }
    const fields = parseObject(value, ["kind", "messageId", "bytes", "sha256"])
    if (kind !== "reference") fail(OperationCode.InvalidRequest)
    return { kind, messageId: messageId(fields["messageId"]), bytes: sequence(fields["bytes"]), sha256: digest(fields["sha256"]) }
  }

  /** The v0.2.4 short-ID fields: all three or none (results retained before). */
  private shortFields(value: unknown): string[] {
    return optional(value, "ref").length === 0 ? [] : ["ref", "threadRef", "threadName"]
  }

  private messageFields(fields: Record<string, unknown>): Omit<MessageViewV1, "body"> {
    const short = Object.hasOwn(fields, "ref")
      ? { ref: nullable(fields["ref"], text), threadRef: nullable(fields["threadRef"], text), threadName: nullable(fields["threadName"], text) }
      : {}
    return {
      ...short,
      messageId: messageId(fields["messageId"]),
      threadId: messageId(fields["threadId"]),
      creatorSessionId: nullable(fields["creatorSessionId"], uuid),
      sender: this.identityView(fields["sender"]),
      recipients: unique(array(fields["recipients"], this.identityView), (recipient) => recipient.teammateId),
      timestamp: stamp(fields["timestamp"]),
      kind: choice(fields["kind"], Object.values(MessageKind)),
      priority: choice(fields["priority"], Object.values(MessagePriority)),
      replyExpected: boolean(fields["replyExpected"]),
      inReplyTo: nullable(fields["inReplyTo"], text),
      subject: nullable(fields["subject"], text),
      replaceKey: nullable(fields["replaceKey"], text),
      expiresAt: nullable(fields["expiresAt"], stamp),
    }
  }

  private ackCursor(value: unknown): BulkCursorV1<number> | null {
    if (value === null) return null
    const fields = parseObject(value, ["rootRequestId", "upper", "after"])
    const upper = sequence(fields["upper"])
    return { rootRequestId: uuid(fields["rootRequestId"]), upper, after: sequence(fields["after"], 1, upper) }
  }

  private cancelCursor(value: unknown): CancelCursor | null {
    if (value === null) return null
    const fields = parseObject(value, ["rootRequestId", "upper", "after"])
    const upper = sequence(fields["upper"])
    const after = parseObject(fields["after"], ["storeSeq", "position"])
    return {
      rootRequestId: uuid(fields["rootRequestId"]),
      upper,
      after: { storeSeq: sequence(after["storeSeq"], 1, upper), position: sequence(after["position"]) },
    }
  }

  private readonly waitDeadline = (value: unknown): WaitDeadlineV1 => {
    const fields = parseObject(value, ["bootId", "uptimeMs", "wallMs"])
    return { bootId: text(fields["bootId"]), uptimeMs: sequence(fields["uptimeMs"]), wallMs: sequence(fields["wallMs"]) }
  }

  private decode(value: unknown): RetainedResultV1 {
    const envelope = parseObject(parseJson(value), ["resultVersion", "op", "kind", "data"])
    if (envelope["resultVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
    const kind = choice(envelope["kind"], ["snapshot", "body-refs"])
    const op = choice(envelope["op"], Object.values(RequestOp))
    const raw = envelope["data"]
    const identity = this.identityView
    switch (op) {
      case RequestOp.ThreadUpdate: {
        const data = parseObject(raw, ["thread", "changed"])
        return { resultVersion: 1, op, kind, data: { thread: this.threadSummary(data["thread"]), changed: boolean(data["changed"]) } }
      }
      case RequestOp.Register: {
        const data = parseObject(raw, ["actor"])
        return { resultVersion: 1, op, kind, data: { actor: identity(data["actor"]) } }
      }
      case RequestOp.Join: {
        const data = parseObject(raw, ["actor", "bindingId", "changed", "handoff"])
        const joined = {
          actor: identity(data["actor"]),
          bindingId: uuid(data["bindingId"]),
          changed: boolean(data["changed"]),
          handoff: nullable(data["handoff"], text),
        }
        return { resultVersion: 1, op, kind, data: joined }
      }
      case RequestOp.Leave: {
        const data = parseObject(raw, ["actor", "panes", "changed"])
        return { resultVersion: 1, op, kind, data: { actor: identity(data["actor"]), panes: array(data["panes"], text), changed: boolean(data["changed"]) } }
      }
      case RequestOp.Rename: {
        const data = parseObject(raw, ["actor", "previousName", "changed"])
        const renamed = { actor: identity(data["actor"]), previousName: nullable(data["previousName"], text), changed: boolean(data["changed"]) }
        return { resultVersion: 1, op, kind, data: renamed }
      }
      case RequestOp.SessionCreate: {
        const data = parseObject(raw, ["session", "changed"])
        return { resultVersion: 1, op, kind, data: { session: this.sessionView(data["session"]), changed: boolean(data["changed"]) } }
      }
      case RequestOp.SessionRename: return { resultVersion: 1, op, kind, data: this.sessionRenameData(raw) }
      case RequestOp.Warnings: {
        const data = parseObject(raw, ["actor", "warnings"])
        const warnings = array(data["warnings"], (item) => {
          const warning = parseObject(item, ["messageId", "recipient"])
          return { messageId: anyId(warning["messageId"]), recipient: identity(warning["recipient"]) }
        })
        return { resultVersion: 1, op, kind, data: { actor: identity(data["actor"]), warnings } }
      }
      case RequestOp.Wait: return { resultVersion: 1, op, kind, data: this.waitData(raw) }
      case RequestOp.WaitClaim:
      case RequestOp.WaitFinish: return { resultVersion: 1, op, kind, data: this.waitViewData(raw) }
      case RequestOp.Send:
      case RequestOp.Reply:
      case RequestOp.Broadcast: return { resultVersion: 1, op, kind, data: this.sendData(raw, op) }
      case RequestOp.Read: return { resultVersion: 1, op, kind, data: this.readData(raw) }
      case RequestOp.Ack: {
        const data = parseObject(raw, ["receipt"])
        const receipt = this.receipt(data["receipt"])
        if (receipt.state !== ReceiptState.Acked) fail(OperationCode.InvalidRequest)
        return { resultVersion: 1, op, kind, data: { receipt } }
      }
      case RequestOp.AckAll: return { resultVersion: 1, op, kind, data: this.ackAllData(raw) }
      case RequestOp.Cancel: return { resultVersion: 1, op, kind, data: this.cancelData(raw) }
    }
  }

  private sessionRenameData(raw: unknown): Extract<RetainedResultV1, { op: "session-rename" }>["data"] {
    const data = parseObject(raw, ["session", "previous", "tmux", "changed"])
    const tmux = nullable(data["tmux"], (value) => {
      const fields = parseObject(value, ["socketPath", "sessionId"])
      return { socketPath: text(fields["socketPath"]), sessionId: text(fields["sessionId"]) }
    })
    return { session: this.sessionView(data["session"]), previous: text(data["previous"]), tmux, changed: boolean(data["changed"]) }
  }

  private waitData(raw: unknown): Extract<RetainedResultV1, { op: "wait" }>["data"] {
    const data = parseObject(raw, ["actor", "waitId", "outcome", "policy", "durationMs", "deadline", "emptyStreak"])
    const outcome = choice(data["outcome"], ["waiting", "idle-exit"])
    const deadline = nullable(data["deadline"], this.waitDeadline)
    if ((outcome === "waiting") !== (deadline !== null)) fail(OperationCode.InvalidRequest)
    return {
      actor: this.identityView(data["actor"]),
      waitId: uuid(data["waitId"]),
      outcome,
      policy: choice(data["policy"], ["default", "explicit"]),
      durationMs: sequence(data["durationMs"], 1),
      deadline,
      emptyStreak: sequence(data["emptyStreak"]),
    }
  }

  private waitViewData(raw: unknown): WaitViewV1 {
    const data = parseObject(raw, ["actor", "waitId", "state", "generation", "arrivalRequestId", "reason"])
    const state = choice(data["state"], ["active", "arrived", "timed-out", "interrupted"])
    const arrivalRequestId = nullable(data["arrivalRequestId"], uuid)
    const reason = nullable(data["reason"], text)
    if ((state === "arrived") !== (arrivalRequestId !== null)) fail(OperationCode.InvalidRequest)
    if (reason !== null && state !== "interrupted") fail(OperationCode.InvalidRequest)
    const generation = sequence(data["generation"])
    return { actor: this.identityView(data["actor"]), waitId: uuid(data["waitId"]), state, generation, arrivalRequestId, reason }
  }

  private sendData(raw: unknown, op: SendResult["op"]): SendResult["data"] {
    const hasWait = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "wait")
    const data = parseObject(raw, ["message", "receipts", "replaced", ...(hasWait ? ["wait"] : [])])
    const message = this.message(data["message"])
    const receipts = unique(array(data["receipts"], this.receipt), (receipt) => receipt.recipientId)
    const expectedKind = op === RequestOp.Send ? MessageKind.Message : op
    const receiptsMatch = receipts.every((receipt, index) => receipt.messageId === message.messageId
      && receipt.recipientId === message.recipients[index]?.teammateId
      && receipt.state === ReceiptState.Unread)
    if (message.kind !== expectedKind || receipts.length !== message.recipients.length || !receiptsMatch) fail(OperationCode.InvalidRequest)
    const replaced = unique(array(data["replaced"], (value) => {
      const ref = parseObject(value, ["messageId", "recipientId"])
      return { messageId: messageId(ref["messageId"]), recipientId: uuid(ref["recipientId"]) }
    }), (ref) => `${ref.messageId}/${ref.recipientId}`)
    if (!hasWait) return { message, receipts, replaced }
    const wait = parseObject(data["wait"], ["waitId", "durationMs", "deadline"])
    const waitView = { waitId: uuid(wait["waitId"]), durationMs: sequence(wait["durationMs"], 1), deadline: this.waitDeadline(wait["deadline"]) }
    return { message, receipts, replaced, wait: waitView }
  }

  private readData(raw: unknown): ReadResult["data"] {
    const data = parseObject(raw, ["actor", "items", "empty", "remaining", "cancelled", "selection"])
    const actor = this.identityView(data["actor"])
    const items = unique(array(data["items"], (value) => {
      const item = parseObject(value, ["message", "receipt"])
      const message = this.message(item["message"])
      const receipt = this.receipt(item["receipt"])
      const addressed = message.recipients.some((recipient) => recipient.teammateId === actor.teammateId)
      const readByActor = receipt.messageId === message.messageId && receipt.recipientId === actor.teammateId
        && receipt.state === ReceiptState.Read && receipt.readAt !== null
      if (!readByActor || !addressed) fail(OperationCode.InvalidRequest)
      return { message, receipt }
    }), (item) => item.message.messageId)
    const empty = boolean(data["empty"])
    const keys = items.map((item) => this.pageKey(item.message, item.receipt.seq ?? 0))
    if (empty !== (items.length === 0) || !this.chronological(keys)) fail(OperationCode.InvalidRequest)
    return {
      actor,
      items,
      empty,
      remaining: sequence(data["remaining"]),
      cancelled: sequence(data["cancelled"]),
      selection: choice(data["selection"], ["oldest", "latest"]),
    }
  }

  private ackAllData(raw: unknown): Extract<RetainedResultV1, { op: "ack-all" }>["data"] {
    // Results retained before v0.2.3 have no `skipped` list.
    const data = parseObject(raw, ["actor", "receipts", ...optional(raw, "skipped"), "cursor"])
    const actor = this.identityView(data["actor"])
    const receipts = unique(array(data["receipts"], this.receipt), (receipt) => receipt.messageId)
    // An absent list stays absent so a retained result re-encodes to its stored bytes.
    const skipped = data["skipped"] === undefined ? {} : { skipped: unique(array(data["skipped"], messageId), (id) => id) }
    const foreign = receipts.some((receipt) => receipt.recipientId !== actor.teammateId || receipt.state !== ReceiptState.Acked)
    if (receipts.length > BULK_LIMIT || (skipped.skipped?.length ?? 0) > BULK_LIMIT || foreign) fail(OperationCode.InvalidRequest)
    return { actor, receipts, ...skipped, cursor: this.ackCursor(data["cursor"]) }
  }

  private cancelData(raw: unknown): Extract<RetainedResultV1, { op: "cancel" }>["data"] {
    const data = parseObject(raw, ["actor", "items", "cursor"])
    const items = unique(array(data["items"], (value) => {
      const item = parseObject(value, ["messageId", "recipientId", "state", "changed"])
      const state = choice(item["state"], ["cancelled", "read", "acked", "superseded", "missing"])
      const changed = boolean(item["changed"])
      if (changed && state !== "cancelled") fail(OperationCode.InvalidRequest)
      return { messageId: messageId(item["messageId"]), recipientId: uuid(item["recipientId"]), state, changed }
    }), (item) => `${item.messageId}/${item.recipientId}`)
    if (items.length > BULK_LIMIT) fail(OperationCode.InvalidRequest)
    return { actor: this.identityView(data["actor"]), items, cursor: this.cancelCursor(data["cursor"]) }
  }

  /** Whether a decoded retained result is exactly what REQUEST committed at COMMITTEDAT. */
  private agrees(result: RetainedResultV1, request: RequestV1, committedAt: string): boolean {
    const actor = request.input.actor
    const sameActor = (view: IdentityViewV1): boolean => view.teammateId === actor.teammateId && view.sessionId === actor.sessionId
    switch (result.op) {
      case RequestOp.Send:
      case RequestOp.Reply:
      case RequestOp.Broadcast: return this.sendAgrees(result, request, committedAt)
      case RequestOp.Read: return this.readAgrees(result, request, committedAt)
      case RequestOp.Ack:
        return request.op === RequestOp.Ack && result.data.receipt.messageId === request.input.messageId
          && result.data.receipt.recipientId === actor.teammateId
      case RequestOp.Wait: {
        if (request.op !== RequestOp.Wait || !sameActor(result.data.actor) || result.data.waitId !== request.input.waitId) return false
        const { timeoutSeconds } = request.input
        if (result.data.policy !== (timeoutSeconds === null ? "default" : "explicit")) return false
        return timeoutSeconds === null || result.data.durationMs === timeoutSeconds * 1000
      }
      case RequestOp.Register: return sameActor(result.data.actor)
      case RequestOp.Join:
        return request.op === RequestOp.Join && result.data.actor.session.toLowerCase() === request.input.session.toLowerCase()
          && result.data.actor.teammate.toLowerCase() === request.input.teammate.toLowerCase()
      case RequestOp.Leave: return request.op === RequestOp.Leave && sameActor(result.data.actor)
      case RequestOp.ThreadUpdate: {
        if (request.op !== RequestOp.ThreadUpdate) return false
        const { thread } = result.data
        switch (request.input.action) {
          case "title": return thread.subject === request.input.title
          case "close": return thread.state === "closed"
          case "reopen": return thread.state === "open"
        }
        return true
      }
      case RequestOp.Rename:
        return request.op === RequestOp.Rename && sameActor(result.data.actor) && result.data.actor.teammate === request.input.name
      case RequestOp.SessionCreate: return request.op === RequestOp.SessionCreate
      case RequestOp.SessionRename: return request.op === RequestOp.SessionRename && result.data.session.name === request.input.to
      case RequestOp.Warnings:
        return request.op === RequestOp.Warnings && sameActor(result.data.actor) && result.data.warnings.length <= BULK_LIMIT
      case RequestOp.WaitClaim:
      case RequestOp.WaitFinish:
        return request.op === result.op && sameActor(result.data.actor) && result.data.waitId === request.input.waitId
      case RequestOp.AckAll:
      case RequestOp.Cancel: {
        if (!sameActor(result.data.actor)) return false
        const firstPage = request.op === result.op && request.input.previousRequestId === null
        return result.data.cursor === null || !firstPage || result.data.cursor.rootRequestId === request.requestId
      }
    }
  }

  private sendAgrees(result: SendResult, request: RequestV1, committedAt: string): boolean {
    if (request.op !== RequestOp.Send && request.op !== RequestOp.Reply && request.op !== RequestOp.Broadcast) return false
    const { input } = request
    const message = result.data.message
    const actor = input.actor
    const recipients = message.recipients.map(({ sessionId, teammateId }) => ({ sessionId, teammateId }))
    const sameSender = message.sender.teammateId === actor.teammateId && message.sender.sessionId === actor.sessionId
    const sameContent = message.body.kind === "inline" && message.body.text === input.body && message.priority === input.priority
      && message.replyExpected === input.replyExpected && message.replaceKey === input.replaceKey
    if (!sameSender || canonicalJson(recipients) !== canonicalJson(input.targets) || !sameContent) return false
    const expires = input.ttlSeconds === null ? null : new Date(new Date(committedAt).getTime() + input.ttlSeconds * 1000).toISOString()
    if (message.timestamp !== committedAt || message.expiresAt !== expires) return false
    if (!result.data.receipts.every((receipt) => this.freshReceipt(receipt, committedAt))) return false
    const wait = result.data.wait
    const waitAgrees = input.wait === undefined
      ? wait === undefined
      : wait?.waitId === input.wait.waitId && wait.durationMs === input.wait.seconds * 1000
    if (!waitAgrees) return false
    if (request.op === RequestOp.Reply) return message.inReplyTo === request.input.inReplyTo
    const { thread, subject } = request.input
    if (message.subject !== subject || message.inReplyTo !== null) return false
    if (thread === undefined) return message.threadId === message.messageId && message.creatorSessionId === actor.sessionId
    return thread === "reuse" || message.threadId === thread
  }

  /** A receipt as a send writes it: enqueued at commit, sequenced, and untouched since. */
  private freshReceipt(receipt: ReceiptViewV1, committedAt: string): boolean {
    const untouched = [receipt.readAt, receipt.readBy, receipt.ackedAt, receipt.ackedBy, receipt.ackNote, receipt.cancelledAt, receipt.cancelledBy,
      receipt.supersededAt, receipt.supersededBy, receipt.notifiedAt].every((value) => value === null)
    return untouched && receipt.enqueuedAt === committedAt && receipt.seq !== null && receipt.seq >= 1
  }

  private readAgrees(result: ReadResult, request: RequestV1, committedAt: string): boolean {
    if (request.op !== RequestOp.Read) return false
    const { input } = request
    const actor = result.data.actor
    if (actor.teammateId !== input.actor.teammateId || actor.sessionId !== input.actor.sessionId) return false
    if (result.data.items.length > input.max || result.data.selection !== (input.latest ? "latest" : "oldest")) return false
    const only = input.only
    if (only !== null && result.data.items.some((item) => !only.includes(item.message.messageId))) return false
    return result.data.items.every((item) => item.receipt.readAt === committedAt
      && canonicalJson(item.receipt.readBy) === canonicalJson(input.audit)
      && (item.message.expiresAt === null || item.message.expiresAt > committedAt))
  }
}

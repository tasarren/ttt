import { z } from "zod"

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
  ThreadState,
  canonicalJson,
} from "@ttt/core"
import type {
  BodyReferenceV1,
  IdentityViewV1,
  MessageHeaderV1,
  MessageViewV1,
  PageKeyV1,
  ReceiptViewV1,
  RequestV1,
  RetainedResultV1,
  ThreadSummaryV1,
} from "@ttt/core"
import {
  anyIdSchema,
  digestSchema,
  fail,
  isoStampSchema,
  messageIdSchema,
  parseJson,
  parseWithOperationError,
  safeIntSchema,
  uuidSchema,
  wellFormedTextSchema,
} from "@ttt/engine"

const MessageKindSchema = z.enum(MessageKind)
const MessagePrioritySchema = z.enum(MessagePriority)
const ReceiptStateSchema = z.enum(ReceiptState)
const RequestOpSchema = z.enum(RequestOp)
const ThreadStateSchema = z.enum(ThreadState)

const ResultKindSchema = z.enum(["snapshot", "body-refs"])
const SelectionModeSchema = z.enum(["oldest", "latest"])
const WaitStateSchema = z.enum(["active", "arrived", "timed-out", "interrupted"])
const WaitPolicyModeSchema = z.enum(["default", "explicit"])
const WaitOutcomeModeSchema = z.enum(["waiting", "idle-exit"])
const CancelStateSchema = z.enum(["cancelled", "read", "acked", "superseded", "missing"])

const ActorRefSchema = z.strictObject({
  sessionId: uuidSchema,
  teammateId: uuidSchema,
})

const AuditObjectSchema = z.strictObject({
  session: wellFormedTextSchema,
  window: wellFormedTextSchema,
}).nullable()

const IdentityViewSchema = z.strictObject({
  sessionId: uuidSchema,
  teammateId: uuidSchema,
  session: wellFormedTextSchema,
  teammate: wellFormedTextSchema,
})

const SessionViewSchema = z.strictObject({
  id: uuidSchema,
  name: wellFormedTextSchema,
})

const InlineBodySchema = z.strictObject({
  kind: z.literal("inline"),
  text: wellFormedTextSchema,
})

const ReferenceBodySchema = z.strictObject({
  kind: z.literal("reference"),
  messageId: messageIdSchema,
  bytes: safeIntSchema(0),
  sha256: digestSchema,
})

const BodyViewSchema = z.discriminatedUnion("kind", [InlineBodySchema, ReferenceBodySchema])

const UniqueRecipientsSchema = z.array(IdentityViewSchema).superRefine((recipients, context) => {
  if (new Set(recipients.map((recipient) => recipient.teammateId)).size !== recipients.length) {
    context.addIssue({ code: "custom", message: "duplicate reference" })
  }
})

const MessageBaseShape = {
  messageId: messageIdSchema,
  threadId: messageIdSchema,
  creatorSessionId: uuidSchema.nullable(),
  sender: IdentityViewSchema,
  recipients: UniqueRecipientsSchema,
  timestamp: isoStampSchema,
  kind: MessageKindSchema,
  priority: MessagePrioritySchema,
  replyExpected: z.boolean({ error: "expected boolean" }),
  inReplyTo: wellFormedTextSchema.nullable(),
  subject: wellFormedTextSchema.nullable(),
  replaceKey: wellFormedTextSchema.nullable(),
  expiresAt: isoStampSchema.nullable(),
  // v0.2.4 short-ID fields: either all three are present or none are.
  ref: wellFormedTextSchema.nullable().optional(),
  threadRef: wellFormedTextSchema.nullable().optional(),
  threadName: wellFormedTextSchema.nullable().optional(),
}

function refineShortFields(
  value: { ref?: string | null | undefined; threadRef?: string | null | undefined; threadName?: string | null | undefined },
  context: z.RefinementCtx,
): void {
  const presentCount = [value.ref !== undefined, value.threadRef !== undefined, value.threadName !== undefined]
    .filter(Boolean).length
  if (presentCount !== 0 && presentCount !== 3) {
    context.addIssue({ code: "custom", message: "short ID fields must appear together" })
  }
}

const MessageViewSchema = z.strictObject({
  ...MessageBaseShape,
  body: BodyViewSchema,
}).superRefine((message, context) => {
  refineShortFields(message, context)
  if (message.body.kind === "reference" && message.body.messageId !== message.messageId) {
    context.addIssue({ code: "custom", message: "reference body message ID mismatch" })
  }
})

const MessageHeaderSchema = z.strictObject({
  ...MessageBaseShape,
  preview: wellFormedTextSchema,
  previewTruncated: z.boolean({ error: "expected boolean" }),
}).superRefine(refineShortFields)

const ThreadSummarySchema = z.strictObject({
  threadId: messageIdSchema,
  ref: wellFormedTextSchema.nullable(),
  creatorSessionId: uuidSchema.nullable(),
  subject: wellFormedTextSchema.nullable(),
  state: ThreadStateSchema,
  closedAt: isoStampSchema.nullable(),
  closedBy: IdentityViewSchema.nullable(),
  rootSender: IdentityViewSchema.nullable(),
})

const ReceiptViewSchema = z.strictObject({
  messageId: messageIdSchema,
  recipientId: uuidSchema,
  seq: safeIntSchema(Number.MIN_SAFE_INTEGER).nullable(),
  state: ReceiptStateSchema,
  enqueuedAt: isoStampSchema,
  notifiedAt: isoStampSchema.nullable(),
  readAt: isoStampSchema.nullable(),
  readBy: AuditObjectSchema,
  ackedAt: isoStampSchema.nullable(),
  ackedBy: AuditObjectSchema,
  ackNote: wellFormedTextSchema.nullable(),
  cancelledAt: isoStampSchema.nullable(),
  cancelledBy: AuditObjectSchema,
  supersededAt: isoStampSchema.nullable(),
  supersededBy: wellFormedTextSchema.nullable(),
})

const WaitDeadlineSchema = z.strictObject({
  bootId: wellFormedTextSchema,
  uptimeMs: safeIntSchema(0),
  wallMs: safeIntSchema(0),
})

const SendWaitViewSchema = z.strictObject({
  waitId: uuidSchema,
  durationMs: safeIntSchema(1),
  deadline: WaitDeadlineSchema,
})

const ReplacedRefSchema = z.strictObject({
  messageId: messageIdSchema,
  recipientId: uuidSchema,
})

const AckCursorSchema = z.strictObject({
  rootRequestId: uuidSchema,
  upper: safeIntSchema(0),
  after: safeIntSchema(1),
}).superRefine((cursor, context) => {
  if (cursor.after > cursor.upper) {
    context.addIssue({ code: "custom", message: "cursor after exceeds upper" })
  }
}).nullable()

const CancelCursorSchema = z.strictObject({
  rootRequestId: uuidSchema,
  upper: safeIntSchema(0),
  after: z.strictObject({
    storeSeq: safeIntSchema(1),
    position: safeIntSchema(0),
  }),
}).superRefine((cursor, context) => {
  if (cursor.after.storeSeq > cursor.upper) {
    context.addIssue({ code: "custom", message: "cursor storeSeq exceeds upper" })
  }
}).nullable()

const ThreadUpdateDataSchema = z.strictObject({
  thread: ThreadSummarySchema,
  changed: z.boolean({ error: "expected boolean" }),
})

const RegisterDataSchema = z.strictObject({
  actor: IdentityViewSchema,
})

const JoinDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  bindingId: uuidSchema,
  changed: z.boolean({ error: "expected boolean" }),
  handoff: wellFormedTextSchema.nullable(),
})

const LeaveDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  panes: z.array(wellFormedTextSchema),
  changed: z.boolean({ error: "expected boolean" }),
})

const RenameDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  previousName: wellFormedTextSchema.nullable(),
  changed: z.boolean({ error: "expected boolean" }),
})

const SessionCreateDataSchema = z.strictObject({
  session: SessionViewSchema,
  changed: z.boolean({ error: "expected boolean" }),
})

const SessionRenameDataSchema = z.strictObject({
  session: SessionViewSchema,
  previous: wellFormedTextSchema,
  tmux: z.strictObject({
    socketPath: wellFormedTextSchema,
    sessionId: wellFormedTextSchema,
  }).nullable(),
  changed: z.boolean({ error: "expected boolean" }),
})

const WarningsDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  warnings: z.array(z.strictObject({
    messageId: anyIdSchema,
    recipient: IdentityViewSchema,
  })),
})

const WaitDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  waitId: uuidSchema,
  outcome: WaitOutcomeModeSchema,
  policy: WaitPolicyModeSchema,
  durationMs: safeIntSchema(1),
  deadline: WaitDeadlineSchema.nullable(),
  emptyStreak: safeIntSchema(0),
}).superRefine((data, context) => {
  if ((data.outcome === "waiting") !== (data.deadline !== null)) {
    context.addIssue({ code: "custom", message: "wait outcome and deadline mismatch" })
  }
})

const WaitViewDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  waitId: uuidSchema,
  state: WaitStateSchema,
  generation: safeIntSchema(0),
  arrivalRequestId: uuidSchema.nullable(),
  reason: wellFormedTextSchema.nullable(),
}).superRefine((data, context) => {
  if ((data.state === "arrived") !== (data.arrivalRequestId !== null)) {
    context.addIssue({ code: "custom", message: "wait state and arrivalRequestId mismatch" })
  }
  if (data.reason !== null && data.state !== "interrupted") {
    context.addIssue({ code: "custom", message: "only interrupted waits carry a reason" })
  }
})

const SendDataSchema = z.strictObject({
  message: MessageViewSchema,
  receipts: z.array(ReceiptViewSchema),
  replaced: z.array(ReplacedRefSchema),
  wait: SendWaitViewSchema.optional(),
})

const ReadItemSchema = z.strictObject({
  message: MessageViewSchema,
  receipt: ReceiptViewSchema,
})

const ReadDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  items: z.array(ReadItemSchema),
  empty: z.boolean({ error: "expected boolean" }),
  remaining: safeIntSchema(0),
  cancelled: safeIntSchema(0),
  selection: SelectionModeSchema,
})

const AckDataSchema = z.strictObject({
  receipt: ReceiptViewSchema,
}).superRefine((data, context) => {
  if (data.receipt.state !== ReceiptState.Acked) {
    context.addIssue({ code: "custom", message: "ack receipt must be acked" })
  }
})

const AckAllDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  receipts: z.array(ReceiptViewSchema),
  skipped: z.array(messageIdSchema).optional(),
  cursor: AckCursorSchema,
})

const CancelItemSchema = z.strictObject({
  messageId: messageIdSchema,
  recipientId: uuidSchema,
  state: CancelStateSchema,
  changed: z.boolean({ error: "expected boolean" }),
}).superRefine((item, context) => {
  if (item.changed && item.state !== "cancelled") {
    context.addIssue({ code: "custom", message: "only cancelled items may be marked changed" })
  }
})

const CancelDataSchema = z.strictObject({
  actor: IdentityViewSchema,
  items: z.array(CancelItemSchema),
  cursor: CancelCursorSchema,
})

const ResultEnvelopeSchema = z.strictObject({
  resultVersion: z.unknown(),
  op: z.unknown(),
  kind: z.unknown(),
  data: z.unknown(),
})

type SendResult = Extract<RetainedResultV1, { op: "send" | "reply" | "broadcast" }>
type ReadResult = Extract<RetainedResultV1, { op: "read" }>

function assertUnique<T>(items: T[], keyOf: (item: T) => string): T[] {
  if (new Set(items.map(keyOf)).size !== items.length) {
    fail(OperationCode.InvalidRequest, "duplicate reference")
  }
  return items
}

/**
 * Closed Zod v4 decoding and encoding rules for retained results and the views inside them.
 * Every decoder refuses unknown fields and wrong types; a retained result also has to agree
 * with the request that produced it.
 */
export class ResultCodec {
  readonly identityView = (value: unknown): IdentityViewV1 => {
    return parseWithOperationError(IdentityViewSchema, value)
  }

  message(value: unknown): MessageViewV1 {
    return parseWithOperationError(MessageViewSchema, value) as MessageViewV1
  }

  messageHeader(value: unknown): MessageHeaderV1 {
    return parseWithOperationError(MessageHeaderSchema, value) as MessageHeaderV1
  }

  threadSummary(value: unknown): ThreadSummaryV1 {
    return parseWithOperationError(ThreadSummarySchema, value)
  }

  readonly receipt = (value: unknown): ReceiptViewV1 => {
    return parseWithOperationError(ReceiptViewSchema, value)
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

  private decode(value: unknown): RetainedResultV1 {
    const envelope = parseWithOperationError(ResultEnvelopeSchema, parseJson(value))
    if (envelope.resultVersion !== 1) fail(OperationCode.UnsupportedVersion)
    const kind = parseWithOperationError(ResultKindSchema, envelope.kind)
    const op = parseWithOperationError(RequestOpSchema, envelope.op)
    const raw = envelope.data

    switch (op) {
      case RequestOp.ThreadUpdate:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(ThreadUpdateDataSchema, raw) }
      case RequestOp.Register:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(RegisterDataSchema, raw) }
      case RequestOp.Join:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(JoinDataSchema, raw) }
      case RequestOp.Leave:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(LeaveDataSchema, raw) }
      case RequestOp.Rename:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(RenameDataSchema, raw) }
      case RequestOp.SessionCreate:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(SessionCreateDataSchema, raw) }
      case RequestOp.SessionRename:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(SessionRenameDataSchema, raw) }
      case RequestOp.Warnings:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(WarningsDataSchema, raw) }
      case RequestOp.Wait:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(WaitDataSchema, raw) }
      case RequestOp.WaitClaim:
      case RequestOp.WaitFinish:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(WaitViewDataSchema, raw) }
      case RequestOp.Send:
      case RequestOp.Reply:
      case RequestOp.Broadcast:
        return { resultVersion: 1, op, kind, data: this.validateSendData(raw, op) }
      case RequestOp.Read:
        return { resultVersion: 1, op, kind, data: this.validateReadData(raw) }
      case RequestOp.Ack:
        return { resultVersion: 1, op, kind, data: parseWithOperationError(AckDataSchema, raw) }
      case RequestOp.AckAll:
        return { resultVersion: 1, op, kind, data: this.validateAckAllData(raw) }
      case RequestOp.Cancel:
        return { resultVersion: 1, op, kind, data: this.validateCancelData(raw) }
    }
  }

  private validateSendData(raw: unknown, op: SendResult["op"]): SendResult["data"] {
    const data = parseWithOperationError(SendDataSchema, raw)
    const message = data.message as MessageViewV1
    const receipts = assertUnique(data.receipts, (receipt) => receipt.recipientId)
    const expectedKind = op === RequestOp.Send ? MessageKind.Message : op
    const receiptsMatch = receipts.every((receipt, index) => (
      receipt.messageId === message.messageId
      && receipt.recipientId === message.recipients[index]?.teammateId
      && receipt.state === ReceiptState.Unread
    ))
    if (message.kind !== expectedKind || receipts.length !== message.recipients.length || !receiptsMatch) {
      fail(OperationCode.InvalidRequest)
    }
    const replaced = assertUnique(data.replaced, (ref) => `${ref.messageId}/${ref.recipientId}`)
    if (data.wait === undefined) return { message, receipts, replaced }
    return { message, receipts, replaced, wait: data.wait }
  }

  private validateReadData(raw: unknown): ReadResult["data"] {
    const data = parseWithOperationError(ReadDataSchema, raw)
    const items = assertUnique(data.items, (item) => item.message.messageId) as ReadResult["data"]["items"]
    for (const item of items) {
      const addressed = item.message.recipients.some((recipient) => recipient.teammateId === data.actor.teammateId)
      const readByActor = item.receipt.messageId === item.message.messageId
        && item.receipt.recipientId === data.actor.teammateId
        && item.receipt.state === ReceiptState.Read
        && item.receipt.readAt !== null
      if (!readByActor || !addressed) fail(OperationCode.InvalidRequest)
    }
    const keys = items.map((item) => this.pageKey(item.message, item.receipt.seq ?? 0))
    if (data.empty !== (items.length === 0) || !this.chronological(keys)) fail(OperationCode.InvalidRequest)
    return {
      actor: data.actor,
      items,
      empty: data.empty,
      remaining: data.remaining,
      cancelled: data.cancelled,
      selection: data.selection,
    }
  }

  private validateAckAllData(raw: unknown): Extract<RetainedResultV1, { op: "ack-all" }>["data"] {
    const data = parseWithOperationError(AckAllDataSchema, raw)
    const receipts = assertUnique(data.receipts, (receipt) => receipt.messageId)
    const skipped = data.skipped === undefined ? undefined : assertUnique(data.skipped, (id) => id)
    const foreign = receipts.some((receipt) => receipt.recipientId !== data.actor.teammateId || receipt.state !== ReceiptState.Acked)
    if (receipts.length > BULK_LIMIT || (skipped?.length ?? 0) > BULK_LIMIT || foreign) {
      fail(OperationCode.InvalidRequest)
    }
    return {
      actor: data.actor,
      receipts,
      ...(skipped === undefined ? {} : { skipped }),
      cursor: data.cursor,
    }
  }

  private validateCancelData(raw: unknown): Extract<RetainedResultV1, { op: "cancel" }>["data"] {
    const data = parseWithOperationError(CancelDataSchema, raw)
    const items = assertUnique(data.items, (item) => `${item.messageId}/${item.recipientId}`)
    if (items.length > BULK_LIMIT) fail(OperationCode.InvalidRequest)
    return {
      actor: data.actor,
      items,
      cursor: data.cursor,
    }
  }

  /** Whether a decoded retained result is exactly what REQUEST committed at COMMITTEDAT. */
  private agrees(result: RetainedResultV1, request: RequestV1, committedAt: string): boolean {
    const actor = ActorRefSchema.parse(request.input.actor)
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

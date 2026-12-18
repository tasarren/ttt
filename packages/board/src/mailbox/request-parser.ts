import { z } from "zod"

import {
  BODY_LIMIT,
  BroadcastAudience,
  CHAT_KINDS,
  CallerMode,
  CancelSelectionKind,
  FRAME_UUID,
  MessagePriority,
  OperationCode,
  REQUEST_LIMIT,
  RESULT_LIMIT,
  ReplyAudience,
  RequestOp,
  ThreadAction,
  WaitOutcome,
  canonicalJson,
} from "@ttt/core"
import type {
  ActorRef,
  AuditV1,
  MessageOptionsV1,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  TmuxEvidenceV1,
  TmuxServerEvidenceV1,
} from "@ttt/core"
import {
  anyIdSchema,
  digestSchema,
  fail,
  messageIdSchema,
  nameSchema,
  newNameSchema,
  parseJson,
  parseWithOperationError,
  safeIntSchema,
  uuidSchema,
  wellFormedTextSchema,
} from "@ttt/engine"

const BroadcastAudienceSchema = z.enum(BroadcastAudience)
const ChatKindSchema = z.enum(CHAT_KINDS)
const MessagePrioritySchema = z.enum(MessagePriority)
const ReplyAudienceSchema = z.enum(ReplyAudience)
const RequestOpSchema = z.enum(RequestOp)
const ThreadActionSchema = z.enum(ThreadAction)
const WaitOutcomeSchema = z.enum(WaitOutcome)

/** One wait may last at most a day; a longer one is a configuration error, not a wait. */
const WAIT_SECONDS_LIMIT = 86_400
const TTL_SECONDS_LIMIT = 2_592_000
const READ_MAX_LIMIT = 1000
const MAX_IDLE_LIMIT = 1000

const DIGITS_RE = /^\d+$/
const BOOT_ID_RE = /^[0-9a-f-]{36}$/i
const TMUX_SESSION_ID_RE = /^\$\d+$/
const TMUX_PANE_ID_RE = /^%\d+$/
const TMUX_WINDOW_ID_RE = /^@\d+$/

const ActorRefSchema = z.strictObject({
  sessionId: uuidSchema,
  teammateId: uuidSchema,
})

const AuditObjectSchema = z.strictObject({
  session: wellFormedTextSchema,
  window: wellFormedTextSchema,
})

const AuditSchema = AuditObjectSchema.nullable()

function normalizedTextSchema(mode: "body" | "trim" | "key"): z.ZodString {
  return wellFormedTextSchema.superRefine((rawText, context) => {
    const hasInvalidWhitespace = rawText.trim() === ""
      || (mode === "trim" && rawText.trim() !== rawText)
      || (mode === "body" && rawText.trimEnd() !== rawText)
    if (hasInvalidWhitespace) {
      context.addIssue({
        code: "custom",
        message: "text was not normalized before publication",
      })
      return
    }
    if (mode === "body" && Buffer.byteLength(rawText) > BODY_LIMIT) {
      context.addIssue({
        code: "custom",
        message: "body too large",
        params: { operationCode: OperationCode.BodyTooLarge },
      })
    }
  })
}

const BodyTextSchema = normalizedTextSchema("body")
const TrimmedTextSchema = normalizedTextSchema("trim")
const KeyTextSchema = normalizedTextSchema("key")

const DigitsSchema = wellFormedTextSchema.refine((rawText) => DIGITS_RE.test(rawText), {
  message: "expected digits",
})

const BootIdSchema = wellFormedTextSchema.refine((rawText) => BOOT_ID_RE.test(rawText), {
  message: "invalid boot ID",
})

const TmuxSessionIdSchema = wellFormedTextSchema.refine((rawText) => TMUX_SESSION_ID_RE.test(rawText), {
  message: "invalid tmux session ID",
})

const TmuxPaneIdSchema = wellFormedTextSchema.refine((rawText) => TMUX_PANE_ID_RE.test(rawText), {
  message: "invalid tmux pane ID",
})

const TmuxWindowIdSchema = wellFormedTextSchema.refine((rawText) => TMUX_WINDOW_ID_RE.test(rawText), {
  message: "invalid tmux window ID",
})

const AbsoluteSocketPathSchema = wellFormedTextSchema.refine((rawText) => rawText.startsWith("/"), {
  message: "socket path must be absolute",
})

const SendWaitSchema = z.strictObject({
  waitId: uuidSchema,
  seconds: safeIntSchema(1, WAIT_SECONDS_LIMIT),
})

const UniqueActorTargetsSchema = z.array(ActorRefSchema).superRefine((targets, context) => {
  const seen = new Set(targets.map((target) => target.teammateId))
  if (seen.size !== targets.length) {
    context.addIssue({ code: "custom", message: "duplicate reference" })
  }
})

const UniqueMessageIdsSchema = z.array(messageIdSchema).superRefine((ids, context) => {
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", message: "duplicate reference" })
  }
})

const UniqueAnyIdsSchema = z.array(anyIdSchema).superRefine((ids, context) => {
  if (ids.length === 0) {
    context.addIssue({ code: "custom", message: "empty selection" })
    return
  }
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", message: "duplicate reference" })
  }
})

const MessageOptionsShape = {
  actor: ActorRefSchema,
  targets: UniqueActorTargetsSchema,
  body: BodyTextSchema,
  priority: MessagePrioritySchema,
  replyExpected: z.boolean({ error: "expected boolean" }),
  replaceKey: KeyTextSchema.nullable(),
  ttlSeconds: safeIntSchema(1, TTL_SECONDS_LIMIT).nullable(),
  audit: AuditSchema,
  wait: SendWaitSchema.optional(),
}

const ThreadTargetSchema = z.union([z.literal("reuse"), messageIdSchema])

const SendInputSchema = z.strictObject({
  ...MessageOptionsShape,
  subject: TrimmedTextSchema.nullable(),
  thread: ThreadTargetSchema.optional(),
})

const BroadcastInputSchema = z.strictObject({
  ...MessageOptionsShape,
  subject: TrimmedTextSchema.nullable(),
  thread: ThreadTargetSchema.optional(),
  audience: BroadcastAudienceSchema,
})

const ReplyInputSchema = z.strictObject({
  ...MessageOptionsShape,
  inReplyTo: messageIdSchema,
  audience: ReplyAudienceSchema,
  reopen: z.boolean({ error: "expected boolean" }).optional(),
})

const ReadInputSchema = z.strictObject({
  actor: ActorRefSchema,
  max: safeIntSchema(1, READ_MAX_LIMIT),
  latest: z.boolean({ error: "expected boolean" }),
  only: UniqueMessageIdsSchema.nullable(),
  audit: AuditSchema,
  waitId: uuidSchema.optional(),
})

const WaitPolicySchema = z.strictObject({
  seconds: safeIntSchema(1, WAIT_SECONDS_LIMIT),
  maxSeconds: safeIntSchema(1, WAIT_SECONDS_LIMIT),
  maxIdle: safeIntSchema(0, MAX_IDLE_LIMIT),
})

const WaitInputSchema = z.strictObject({
  actor: ActorRefSchema,
  waitId: uuidSchema,
  timeoutSeconds: safeIntSchema(1, WAIT_SECONDS_LIMIT).nullable(),
  policy: WaitPolicySchema,
})

const WaitClaimInputSchema = z.strictObject({
  actor: ActorRefSchema,
  waitId: uuidSchema,
})

const WaitFinishInputSchema = z.strictObject({
  actor: ActorRefSchema,
  waitId: uuidSchema,
  outcome: WaitOutcomeSchema,
})

const RegisterInputSchema = z.strictObject({
  actor: ActorRefSchema,
})

const JoinInputSchema = z.strictObject({
  actor: ActorRefSchema,
  session: newNameSchema,
  teammate: newNameSchema,
  harness: ChatKindSchema,
  chat: KeyTextSchema,
  replace: z.boolean({ error: "expected boolean" }),
  route: wellFormedTextSchema.nullable(),
  bootId: BootIdSchema.nullable(),
})

const LeaveInputSchema = z.strictObject({
  actor: ActorRefSchema,
  handoff: wellFormedTextSchema.nullable(),
  chat: KeyTextSchema.nullable(),
})

const RenameInputSchema = z.strictObject({
  actor: ActorRefSchema,
  name: newNameSchema,
})

const SessionCreateInputSchema = z.strictObject({
  actor: ActorRefSchema,
  name: newNameSchema,
})

const SessionRenameInputSchema = z.strictObject({
  actor: ActorRefSchema,
  from: nameSchema,
  to: newNameSchema,
})

const WarningsInputSchema = z.strictObject({
  actor: ActorRefSchema,
  warnSeconds: safeIntSchema(1, WAIT_SECONDS_LIMIT),
  bindingId: uuidSchema.nullable(),
  maxBytes: safeIntSchema(0, RESULT_LIMIT).nullable(),
})

const ThreadUpdateInputSchema = z.strictObject({
  actor: ActorRefSchema,
  threadId: anyIdSchema,
  action: ThreadActionSchema,
  title: wellFormedTextSchema.nullable(),
})

const AckInputSchema = z.strictObject({
  actor: ActorRefSchema,
  messageId: messageIdSchema,
  note: TrimmedTextSchema.nullable(),
  audit: AuditSchema,
})

const AckAllInputSchema = z.strictObject({
  actor: ActorRefSchema,
  note: TrimmedTextSchema.nullable(),
  audit: AuditSchema,
  previousRequestId: uuidSchema.nullable(),
})

const CancelSelectionIdsSchema = z.strictObject({
  kind: z.literal(CancelSelectionKind.Ids),
  messageIds: UniqueAnyIdsSchema,
})

const CancelSelectionReplaceSchema = z.strictObject({
  kind: z.literal(CancelSelectionKind.Replace),
  replaceKey: KeyTextSchema,
})

const CancelInputSchema = z.strictObject({
  actor: ActorRefSchema,
  selection: z.discriminatedUnion("kind", [CancelSelectionIdsSchema, CancelSelectionReplaceSchema]),
  audit: AuditSchema,
  previousRequestId: uuidSchema.nullable(),
})

const RequestEnvelopeSchema = z.strictObject({
  v: z.unknown(),
  inputVersion: z.unknown(),
  resultVersion: z.unknown(),
  requestId: z.unknown(),
  incarnation: z.unknown(),
  configRevision: z.unknown(),
  caller: z.unknown(),
  op: z.unknown(),
  input: z.unknown(),
})

const CallerSchema = z.strictObject({
  mode: z.unknown(),
})

const TmuxServerEvidenceSchema = z.strictObject({
  socketPath: AbsoluteSocketPathSchema,
  bootId: BootIdSchema,
  pid: safeIntSchema(1),
  startTime: DigitsSchema,
})

const TmuxEvidenceEnvelopeSchema = z.strictObject({
  version: z.unknown(),
  server: z.unknown(),
  session: z.strictObject({
    id: TmuxSessionIdSchema,
    created: DigitsSchema,
  }),
  pane: z.strictObject({
    id: TmuxPaneIdSchema,
    windowId: TmuxWindowIdSchema,
  }),
})

const RegistrationClaimSchema = z.strictObject({
  session: nameSchema,
  teammate: nameSchema,
  evidence: z.unknown(),
  absence: z.unknown().optional(),
  live: z.array(TmuxPaneIdSchema).optional(),
})

const RegistrationTargetSchema = z.strictObject({
  position: safeIntSchema(0),
  claim: z.unknown(),
})

const RegistrationEnvelopeSchema = z.strictObject({
  actor: z.unknown(),
  targets: z.array(RegistrationTargetSchema),
})

const PlainRecordSchema = z.record(z.string(), z.unknown())

function buildMessageOptions(parsed: z.infer<typeof SendInputSchema> | z.infer<typeof ReplyInputSchema>): MessageOptionsV1 {
  const options: MessageOptionsV1 = {
    actor: parsed.actor,
    targets: parsed.targets,
    body: parsed.body,
    priority: parsed.priority,
    replyExpected: parsed.replyExpected,
    replaceKey: parsed.replaceKey,
    ttlSeconds: parsed.ttlSeconds,
    audit: parsed.audit,
    ...(parsed.wait !== undefined ? { wait: parsed.wait } : {}),
  }
  const hasSelfTarget = options.targets.some((target) => target.teammateId === options.actor.teammateId)
  if (options.targets.length === 0 || hasSelfTarget) {
    fail(OperationCode.InvalidRequest, "empty or self audience")
  }
  return options
}

function parseSendOrBroadcast(
  common: {
    readonly v: 1
    readonly inputVersion: 1
    readonly resultVersion: 1
    readonly requestId: string
    readonly incarnation: string
    readonly configRevision: string
    readonly caller: { readonly mode: typeof CallerMode.Explicit }
  },
  op: typeof RequestOp.Send | typeof RequestOp.Broadcast,
  rawInput: unknown,
): RequestV1 {
  const buildRootInput = (
    parsed: z.infer<typeof SendInputSchema>,
  ) => {
    const options = buildMessageOptions(parsed)
    if (parsed.thread !== undefined && parsed.subject !== null) {
      fail(OperationCode.InvalidRequest, "only a new thread takes a subject")
    }
    return {
      ...options,
      ...(parsed.thread !== undefined ? { thread: parsed.thread } : {}),
      subject: parsed.subject,
    }
  }

  if (op === RequestOp.Broadcast) {
    const parsed = parseWithOperationError(BroadcastInputSchema, rawInput)
    return { ...common, op, input: { ...buildRootInput(parsed), audience: parsed.audience } }
  }

  const parsed = parseWithOperationError(SendInputSchema, rawInput)
  return { ...common, op, input: buildRootInput(parsed) }
}

function parseRequest(value: unknown): RequestV1 {
  if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) {
    fail(OperationCode.FrameTooLarge)
  }

  const envelope = parseWithOperationError(RequestEnvelopeSchema, parseJson(value))
  if (envelope.v !== 1 || envelope.inputVersion !== 1 || envelope.resultVersion !== 1) {
    fail(OperationCode.UnsupportedVersion)
  }

  const caller = parseWithOperationError(CallerSchema, envelope.caller)
  if (caller.mode !== CallerMode.Explicit) {
    fail(OperationCode.InvalidRequest, "unsupported caller")
  }

  const common = {
    v: 1,
    inputVersion: 1,
    resultVersion: 1,
    requestId: parseWithOperationError(uuidSchema, envelope.requestId),
    incarnation: parseWithOperationError(uuidSchema, envelope.incarnation),
    configRevision: parseWithOperationError(digestSchema, envelope.configRevision),
    caller: { mode: CallerMode.Explicit },
  } as const

  const op = parseWithOperationError(RequestOpSchema, envelope.op)
  const rawInput = envelope.input
  let request: RequestV1

  switch (op) {
    case RequestOp.Send:
    case RequestOp.Broadcast: {
      request = parseSendOrBroadcast(common, op, rawInput)
      break
    }
    case RequestOp.Reply: {
      const parsed = parseWithOperationError(ReplyInputSchema, rawInput)
      const options = buildMessageOptions(parsed)
      request = {
        ...common,
        op,
        input: {
          ...options,
          inReplyTo: parsed.inReplyTo,
          audience: parsed.audience,
          ...(parsed.reopen !== undefined ? { reopen: parsed.reopen } : {}),
        },
      }
      break
    }
    case RequestOp.Read: {
      const parsed = parseWithOperationError(ReadInputSchema, rawInput)
      request = {
        ...common,
        op,
        input: {
          actor: parsed.actor,
          max: parsed.max,
          latest: parsed.latest,
          only: parsed.only,
          audit: parsed.audit,
          ...(parsed.waitId !== undefined ? { waitId: parsed.waitId } : {}),
        },
      }
      break
    }
    case RequestOp.Wait: {
      const parsed = parseWithOperationError(WaitInputSchema, rawInput)
      if (parsed.policy.seconds > parsed.policy.maxSeconds) {
        fail(OperationCode.InvalidRequest, "wait base exceeds maximum")
      }
      if (parsed.timeoutSeconds !== null && parsed.timeoutSeconds > parsed.policy.maxSeconds) {
        fail(OperationCode.InvalidRequest, "invalid integer")
      }
      request = { ...common, op, input: parsed }
      break
    }
    case RequestOp.WaitClaim: {
      request = { ...common, op, input: parseWithOperationError(WaitClaimInputSchema, rawInput) }
      break
    }
    case RequestOp.WaitFinish: {
      request = { ...common, op, input: parseWithOperationError(WaitFinishInputSchema, rawInput) }
      break
    }
    case RequestOp.Register: {
      request = { ...common, op, input: parseWithOperationError(RegisterInputSchema, rawInput) }
      break
    }
    case RequestOp.Join: {
      request = { ...common, op, input: parseWithOperationError(JoinInputSchema, rawInput) }
      break
    }
    case RequestOp.Leave: {
      const parsed = parseWithOperationError(LeaveInputSchema, rawInput)
      if (parsed.handoff !== null && !parsed.handoff.startsWith("/")) {
        fail(OperationCode.InvalidRequest, "handoff path must be absolute")
      }
      if (parsed.chat !== null && parsed.handoff !== null) {
        fail(OperationCode.InvalidRequest, "a chat end stores no handoff")
      }
      request = { ...common, op, input: parsed }
      break
    }
    case RequestOp.Rename: {
      request = { ...common, op, input: parseWithOperationError(RenameInputSchema, rawInput) }
      break
    }
    case RequestOp.SessionCreate: {
      request = { ...common, op, input: parseWithOperationError(SessionCreateInputSchema, rawInput) }
      break
    }
    case RequestOp.SessionRename: {
      request = { ...common, op, input: parseWithOperationError(SessionRenameInputSchema, rawInput) }
      break
    }
    case RequestOp.Warnings: {
      request = { ...common, op, input: parseWithOperationError(WarningsInputSchema, rawInput) }
      break
    }
    case RequestOp.ThreadUpdate: {
      const parsed = parseWithOperationError(ThreadUpdateInputSchema, rawInput)
      if (parsed.action !== ThreadAction.Title && parsed.title !== null) {
        fail(OperationCode.InvalidRequest, "only a title update names a title")
      }
      const title = parsed.action === ThreadAction.Title
        ? parseWithOperationError(TrimmedTextSchema, parsed.title)
        : null
      request = {
        ...common,
        op,
        input: {
          actor: parsed.actor,
          threadId: parsed.threadId,
          action: parsed.action,
          title,
        },
      }
      break
    }
    case RequestOp.Ack: {
      request = { ...common, op, input: parseWithOperationError(AckInputSchema, rawInput) }
      break
    }
    case RequestOp.AckAll: {
      request = { ...common, op, input: parseWithOperationError(AckAllInputSchema, rawInput) }
      break
    }
    case RequestOp.Cancel: {
      request = { ...common, op, input: parseWithOperationError(CancelInputSchema, rawInput) }
      break
    }
  }

  const wireBytes = Buffer.byteLength(canonicalJson({ ...request, callId: FRAME_UUID })) + 1
  if (wireBytes > REQUEST_LIMIT) {
    fail(OperationCode.FrameTooLarge)
  }
  return request
}

/** The server generation part of the evidence. Malformed input is a request error, never an inferred identity. */
function tmuxServerEvidence(value: unknown): TmuxServerEvidenceV1 {
  return parseWithOperationError(TmuxServerEvidenceSchema, value)
}

/** Exact TASK-18 evidence. Anything malformed is an invalid request, never an inferred identity. */
function parseTmuxEvidence(value: unknown): TmuxEvidenceV1 {
  const envelope = parseWithOperationError(TmuxEvidenceEnvelopeSchema, value)
  if (envelope.version !== 1) {
    fail(OperationCode.UnsupportedVersion)
  }
  return {
    version: 1,
    server: tmuxServerEvidence(envelope.server),
    session: envelope.session,
    pane: envelope.pane,
  }
}

function parseRegistrationClaim(value: unknown): RegistrationClaimV1 {
  const parsed = parseWithOperationError(RegistrationClaimSchema, value)
  return {
    session: parsed.session,
    teammate: parsed.teammate,
    evidence: parseTmuxEvidence(parsed.evidence),
    ...(parsed.absence !== undefined ? { absence: tmuxServerEvidence(parsed.absence) } : {}),
    ...(parsed.live !== undefined ? { live: parsed.live } : {}),
  }
}

function parseRegistration(rawRegistration: unknown, request: RequestV1): RegistrationV1 {
  const parsedRegistration = parseWithOperationError(RegistrationEnvelopeSchema, rawRegistration)
  const targets = parsedRegistration.targets.map((target) => ({
    position: target.position,
    claim: parseRegistrationClaim(target.claim),
  }))

  const inputTargets = "targets" in request.input ? request.input.targets : []
  if (targets.some((target) => target.position >= inputTargets.length)) {
    fail(OperationCode.InvalidRequest, "registration target position")
  }
  if (new Set(targets.map((target) => target.position)).size !== targets.length) {
    fail(OperationCode.InvalidRequest, "duplicate registration target")
  }
  return { actor: parseRegistrationClaim(parsedRegistration.actor), targets }
}

/**
 * The v1 board request boundary: requests, registration claims and tmux evidence. Every malformed input is an
 * `OperationError` (`INVALID_REQUEST`, `UNSUPPORTED_VERSION` or `FRAME_TOO_LARGE`), never an inferred value.
 */
export class RequestParser {
  /** Paged bulk operations: each page names the previous one, and only they may return a next request ID. */
  isBulk<T extends { op: string }>(
    this: void,
    request: T,
  ): request is Extract<T, { op: typeof RequestOp.AckAll | typeof RequestOp.Cancel }> {
    return request.op === RequestOp.AckAll || request.op === RequestOp.Cancel
  }

  actorRef(this: void, value: unknown): ActorRef {
    return parseWithOperationError(ActorRefSchema, value)
  }

  audit(this: void, value: unknown): AuditV1 {
    return parseWithOperationError(AuditSchema, value)
  }

  tmuxServerEvidence(this: void, value: unknown): TmuxServerEvidenceV1 {
    return tmuxServerEvidence(value)
  }

  /** A stored or wire request without registration intent. */
  request(this: void, value: unknown): RequestV1 {
    return parseRequest(value)
  }

  /**
   * A request plus optional registration intent. A claim-free request is byte-identical to version 1; the extra
   * field is semantic input and replay-compared after resolution.
   */
  claimedRequest(this: void, value: unknown): { request: RequestV1; registration: RegistrationV1 | null } {
    if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) {
      fail(OperationCode.FrameTooLarge)
    }
    const rawRecord = parseWithOperationError(PlainRecordSchema, parseJson(value))
    if (!("registration" in rawRecord)) {
      return { request: parseRequest(rawRecord), registration: null }
    }

    const { registration: rawRegistration, ...baseRequest } = rawRecord
    const request = parseRequest(baseRequest)
    const registration = parseRegistration(rawRegistration, request)
    if (Buffer.byteLength(canonicalJson({ ...request, registration, callId: FRAME_UUID })) + 1 > REQUEST_LIMIT) {
      fail(OperationCode.FrameTooLarge)
    }
    return { request, registration }
  }
}

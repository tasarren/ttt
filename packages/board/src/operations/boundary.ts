import { MessageKind, MessagePriority, NAME_RE, OWNER, UUID_RE, ReceiptState } from "../model.ts"
import { RuntimeBindingKind } from "../schema.ts"

export const OperationCode = {
  UnsupportedVersion: "UNSUPPORTED_VERSION", UnknownField: "UNKNOWN_FIELD", InvalidRequest: "INVALID_REQUEST",
  InvalidUtf8: "INVALID_UTF8", FrameTooLarge: "FRAME_TOO_LARGE", BodyTooLarge: "BODY_TOO_LARGE",
  UnknownActor: "UNKNOWN_ACTOR", UnknownTarget: "UNKNOWN_TARGET", UnknownMessage: "UNKNOWN_MESSAGE",
  StaleTarget: "STALE_TARGET", NotRecipient: "NOT_RECIPIENT", NotSender: "NOT_SENDER",
  MessageExpired: "MESSAGE_EXPIRED", ReceiptTerminal: "RECEIPT_TERMINAL", RequestKeyConflict: "REQUEST_KEY_CONFLICT",
  IncarnationMismatch: "STORE_INCARNATION_MISMATCH", ConfigMismatch: "CONFIG_REVISION_MISMATCH",
  ResultTooLarge: "RESULT_TOO_LARGE", IncompatibleResult: "INCOMPATIBLE_RESULT",
  InvalidContinuation: "INVALID_CONTINUATION", ContinuationConflict: "CONTINUATION_CONFLICT", Busy: "BUSY",
  SessionConflict: "SESSION_CONFLICT", IdentityConflict: "IDENTITY_CONFLICT", IdentityUncertain: "IDENTITY_UNCERTAIN",
  StaleBinding: "STALE_BINDING", WaitClosed: "WAIT_CLOSED", WaitActive: "WAIT_ACTIVE", ClaimConflict: "CLAIM_CONFLICT",
  MutualWait: "MUTUAL_WAIT", ThreadClosed: "THREAD_CLOSED", NotParticipant: "NOT_PARTICIPANT",
} as const
export type OperationCode = (typeof OperationCode)[keyof typeof OperationCode]

export class OperationError extends Error {
  readonly code: OperationCode
  /** Extra machine-readable cause for selected refusals (currently the stale tmux server). */
  readonly detail: unknown
  constructor(code: OperationCode, message: string = code, options?: ErrorOptions & { detail?: unknown }) {
    super(`${code}: ${message}`, options)
    this.name = "OperationError"
    this.code = code
    this.detail = options?.detail
  }
}

export const BODY_LIMIT = 1_048_576
export const REQUEST_LIMIT = 6 * BODY_LIMIT + 65_536
export const RESULT_LIMIT = 8 * BODY_LIMIT
export const FRAME_UUID = "00000000-0000-4000-8000-000000000000"
export const CHUNK_LIMIT = 65_536
export const BULK_LIMIT = 100

export type ActorRef = { sessionId: string; teammateId: string }
export type AuditV1 = { session: string; window: string } | null

/** Exact TASK-18 tmux evidence for one verified seat. Server generation scopes the session and pane. */
export type TmuxServerEvidenceV1 = { socketPath: string; bootId: string; pid: number; startTime: string }
type TmuxSessionEvidenceV1 = { id: string; created: string }
type TmuxPaneEvidenceV1 = { id: string; windowId: string }
export type TmuxEvidenceV1 = { version: 1; server: TmuxServerEvidenceV1; session: TmuxSessionEvidenceV1; pane: TmuxPaneEvidenceV1 }
/** A first-call registration intent: requested names plus the exact evidence that selected this seat. */
/** `live`: every pane ID the client observed on the evidence's server generation; it releases bindings to closed panes. */
export type RegistrationClaimV1 = { session: string; teammate: string; evidence: TmuxEvidenceV1; absence?: TmuxServerEvidenceV1; live?: string[] }
/** Optional registration intent on a normal request; input actor/targets then carry placeholders. */
export type RegistrationV1 = { actor: RegistrationClaimV1; targets: { position: number; claim: RegistrationClaimV1 }[] }
/** The concrete identities a claim resolved to; the client uses them to validate the result. */
export type ResolvedRefsV1 = { actor: ActorRef; targets: ActorRef[] }
export type IdentityViewV1 = ActorRef & { session: string; teammate: string }
export type SessionViewV1 = { id: string; name: string }
export type BodyReferenceV1 = { kind: "reference"; messageId: string; bytes: number; sha256: string }
export type BodyV1 = { kind: "inline"; text: string } | BodyReferenceV1
export type MessageViewV1 = {
  messageId: string; threadId: string; creatorSessionId: string | null; sender: IdentityViewV1
  recipients: IdentityViewV1[]; timestamp: string; kind: MessageKind; priority: MessagePriority
  replyExpected: boolean; inReplyTo: string | null; subject: string | null; replaceKey: string | null
  expiresAt: string | null; body: BodyV1
  /** v0.2.4 short IDs (`T20261217-4.3`, `T20261217-4`) and the thread name; absent in results retained before. */
  ref?: string | null; threadRef?: string | null; threadName?: string | null
}
export type MessageHeaderV1 = Omit<MessageViewV1, "body"> & { preview: string; previewTruncated: boolean }
export type ReceiptViewV1 = {
  messageId: string; recipientId: string; seq: number | null; state: ReceiptState; enqueuedAt: string
  notifiedAt: string | null; readAt: string | null; readBy: AuditV1; ackedAt: string | null; ackedBy: AuditV1
  ackNote: string | null; cancelledAt: string | null; cancelledBy: AuditV1; supersededAt: string | null
  supersededBy: string | null
}
export type PageKeyV1 = { timestamp: string; seq: number; messageId: string }
/** Send-with-wait intent: the thread wait opens in the send transaction. */
type SendWaitV1 = { waitId: string; seconds: number }
/** Read-wait idle policy, resolved by the caller's config and frozen in the opening request. */
export type WaitPolicyV1 = { seconds: number; maxSeconds: number; maxIdle: number }
/** A wait deadline: same-boot uptime decides; after a reboot the wall deadline decides. */
export type WaitDeadlineV1 = { bootId: string; uptimeMs: number; wallMs: number }
export type WaitViewV1 = { actor: IdentityViewV1; waitId: string; state: "active" | "arrived" | "timed-out" | "interrupted"; generation: number; arrivalRequestId: string | null; reason: string | null }
type MessageOptions = {
  actor: ActorRef; targets: ActorRef[]; body: string; priority: MessagePriority; replyExpected: boolean
  replaceKey: string | null; ttlSeconds: number | null; audit: AuditV1; wait?: SendWaitV1
}
/**
 * Where a send/broadcast goes. Absent (every request before v0.2.4): a new thread. `reuse`: the newest open
 * unnamed thread whose participants are exactly the actor and the targets, else a new one. A thread ID: that thread.
 */
type ThreadChoice = { thread?: string }
type RequestInput =
  | { op: "send"; input: MessageOptions & ThreadChoice & { subject: string | null } }
  | { op: "broadcast"; input: MessageOptions & ThreadChoice & { subject: string | null; audience: "explicit" } }
  /** `explicit`: targets the caller chose among the thread's participants. */
  | { op: "reply"; input: MessageOptions & { inReplyTo: string; audience: "sender" | "receiver" | "both" | "thread" | "explicit"; reopen?: boolean } }
  | { op: "read"; input: { actor: ActorRef; max: number; latest: boolean; only: string[] | null; audit: AuditV1; waitId?: string } }
  | { op: "wait"; input: { actor: ActorRef; waitId: string; timeoutSeconds: number | null; policy: WaitPolicyV1 } }
  | { op: "wait-claim"; input: { actor: ActorRef; waitId: string } }
  | { op: "register"; input: { actor: ActorRef } }
  /** `actor` is an unused placeholder: the joined teammate is named by session and teammate. */
  | { op: "join"; input: { actor: ActorRef; session: string; teammate: string; harness: ChatKind; chat: string; replace: boolean; route: string | null; bootId: string | null } }
  /** `chat` set: a chat ended (Claude SessionEnd); only that chat binding goes and `handoff` must be null. */
  | { op: "leave"; input: { actor: ActorRef; handoff: string | null; chat: string | null } }
  | { op: "rename"; input: { actor: ActorRef; name: string } }
  /** `actor` is an unused placeholder; a registration claim, when present, names the tmux session to bind. */
  | { op: "session-create"; input: { actor: ActorRef; name: string } }
  | { op: "session-rename"; input: { actor: ActorRef; from: string; to: string } }
  | { op: "warnings"; input: { actor: ActorRef; warnSeconds: number; bindingId: string | null; maxBytes: number | null } }
  | { op: "thread-update"; input: { actor: ActorRef; threadId: string; action: "title" | "close" | "reopen"; title: string | null } }
  | { op: "wait-finish"; input: { actor: ActorRef; waitId: string; outcome: "timed-out" | "interrupted" } }
  | { op: "ack"; input: { actor: ActorRef; messageId: string; note: string | null; audit: AuditV1 } }
  | { op: "ack-all"; input: { actor: ActorRef; note: string | null; audit: AuditV1; previousRequestId: string | null } }
  | { op: "cancel"; input: { actor: ActorRef; selection: { kind: "ids"; messageIds: string[] } | { kind: "replace"; replaceKey: string }; audit: AuditV1; previousRequestId: string | null } }
export type RequestV1 = RequestInput & {
  v: 1; inputVersion: 1; resultVersion: 1; requestId: string; incarnation: string
  configRevision: string; caller: { mode: "explicit" }
}
export type BulkCursorV1<A = number | { storeSeq: number; position: number }> = { rootRequestId: string; upper: number; after: A }
export type ThreadSummaryV1 = {
  threadId: string; ref: string | null; creatorSessionId: string | null; subject: string | null; state: "open" | "closed"
  closedAt: string | null; closedBy: IdentityViewV1 | null; rootSender: IdentityViewV1 | null
}
type ResultData =
  | { op: "send" | "reply" | "broadcast"; data: { message: MessageViewV1; receipts: ReceiptViewV1[]; replaced: { messageId: string; recipientId: string }[]; wait?: { waitId: string; durationMs: number; deadline: WaitDeadlineV1 } } }
  | { op: "wait"; data: { actor: IdentityViewV1; waitId: string; outcome: "waiting" | "idle-exit"; policy: "default" | "explicit"; durationMs: number; deadline: WaitDeadlineV1 | null; emptyStreak: number } }
  | { op: "wait-claim" | "wait-finish"; data: WaitViewV1 }
  | { op: "register"; data: { actor: IdentityViewV1 } }
  /** `handoff`: the path a `leave` stored, returned and cleared by the join that took the teammate. */
  | { op: "join"; data: { actor: IdentityViewV1; bindingId: string; changed: boolean; handoff: string | null } }
  /** `panes`: the tmux descriptors released, so the client can clear their stamps. */
  | { op: "leave"; data: { actor: IdentityViewV1; panes: string[]; changed: boolean } }
  | { op: "rename"; data: { actor: IdentityViewV1; previousName: string | null; changed: boolean } }
  | { op: "session-create"; data: { session: SessionViewV1; changed: boolean } }
  /** `tmux`: the bound tmux session, which the client renames after the commit. */
  | { op: "session-rename"; data: { session: SessionViewV1; previous: string; tmux: { socketPath: string; sessionId: string } | null; changed: boolean } }
  /** Messages the actor sent that no wake reached within `warnSeconds`; each appears in one result only. */
  | { op: "warnings"; data: { actor: IdentityViewV1; warnings: { messageId: string; recipient: IdentityViewV1 }[] } }
  | { op: "thread-update"; data: { thread: ThreadSummaryV1; changed: boolean } }
  | { op: "read"; data: { actor: IdentityViewV1; items: { message: MessageViewV1; receipt: ReceiptViewV1 }[]; empty: boolean; remaining: number; cancelled: number; selection: "oldest" | "latest" } }
  | { op: "ack"; data: { receipt: ReceiptViewV1 } }
  /** `skipped`: reply-expected messages the actor has not answered; ack them by replying first. Absent in results retained before v0.2.3. */
  | { op: "ack-all"; data: { actor: IdentityViewV1; receipts: ReceiptViewV1[]; skipped?: string[]; cursor: BulkCursorV1<number> | null } }
  | { op: "cancel"; data: { actor: IdentityViewV1; items: { messageId: string; recipientId: string; state: "cancelled" | "read" | "acked" | "superseded" | "missing"; changed: boolean }[]; cursor: BulkCursorV1<{ storeSeq: number; position: number }> | null } }
export type RetainedResultV1 = ResultData & { resultVersion: 1; kind: "snapshot" | "body-refs" }
export type OperationReply = { outcome: "committed" | "replay"; result: RetainedResultV1; resultText: string; nextRequestId: string | null; resolved: ResolvedRefsV1 | null }
export type ResultLookup = (Omit<OperationReply, "outcome"> & { resolved: ResolvedRefsV1 }) | null

/** Paged bulk operations: each page names the previous one, and only they may return a next request ID. */
export function isBulk<T extends { op: string }>(request: T): request is Extract<T, { op: "ack-all" | "cancel" }> {
  return request.op === "ack-all" || request.op === "cancel"
}

export function fail(code: OperationCode, message?: string, detail?: unknown): never {
  throw new OperationError(code, message, detail === undefined ? undefined : { detail })
}

export function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value) as unknown
  } catch(error) {
    throw new OperationError(OperationCode.InvalidRequest, "invalid JSON", { cause: error })
  }
}

export function parseObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(OperationCode.InvalidRequest, "expected object")
  const object = value as Record<string, unknown>
  if (Object.keys(object).some((key) => !keys.includes(key))) fail(OperationCode.UnknownField)
  if (keys.some((key) => !Object.hasOwn(object, key))) fail(OperationCode.InvalidRequest, "missing field")
  return object
}

export function text(value: unknown): string {
  if (typeof value !== "string") fail(OperationCode.InvalidRequest, "expected text")
  if (!value.isWellFormed()) fail(OperationCode.InvalidUtf8)
  return value
}
export function uuid(value: unknown): string {
  const result = text(value)
  if (!UUID_RE.test(result)) fail(OperationCode.InvalidRequest, "invalid UUID")
  return result
}
export function messageId(value: unknown): string {
  const result = text(value)
  if (!/^ttt-\d{8}-\d{6}-[0-9a-f]{8}$/.test(result)) fail(OperationCode.InvalidRequest, "invalid message ID")
  return result
}
/** A short thread (`T20261217-4`) or message (`T20261217-4.3`) ID. */
export const SHORT_ID_RE = /^T\d{8}-\d+(?:\.\d+)?$/
/** A message or thread ID a caller typed: the stored `ttt-...` form or the short form. */
export function anyId(value: unknown): string {
  const result = text(value)
  return SHORT_ID_RE.test(result) ? result : messageId(result)
}
export function stamp(value: unknown): string {
  const result = text(value)
  const date = new Date(result)
  if (!/^\d{4}-/.test(result) || Number.isNaN(date.getTime()) || date.toISOString() !== result) fail(OperationCode.InvalidRequest, "invalid timestamp")
  return result
}
export function sequence(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail(OperationCode.InvalidRequest, "invalid integer")
  return value
}
export function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") fail(OperationCode.InvalidRequest, "expected boolean")
  return value
}
export function choice<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  const result = text(value)
  if (!choices.includes(result)) fail(OperationCode.InvalidRequest, "unknown variant")
  return result
}
export function nullable<T>(value: unknown, decode: (item: unknown) => T): T | null {
  return value === null ? null : decode(value)
}
export function array<T>(value: unknown, decode: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) fail(OperationCode.InvalidRequest, "expected array")
  return value.map((item: unknown) => decode(item))
}
export function unique<T>(items: T[], key: (item: T) => string): T[] {
  if (new Set(items.map(key)).size !== items.length) fail(OperationCode.InvalidRequest, "duplicate reference")
  return items
}
export function actorRef(value: unknown): ActorRef {
  const o = parseObject(value, ["sessionId", "teammateId"])
  return { sessionId: uuid(o["sessionId"]), teammateId: uuid(o["teammateId"]) }
}
export function audit(value: unknown): AuditV1 {
  if (value === null) return null
  const o = parseObject(value, ["session", "window"])
  return { session: text(o["session"]), window: text(o["window"]) }
}
export function digest(value: unknown): string {
  const result = text(value)
  if (!/^[0-9a-f]{64}$/.test(result)) fail(OperationCode.InvalidRequest, "invalid digest")
  return result
}

/** Encode validated JSON values without invoking user-defined toJSON or changing array order. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>()
  const encode = (item: unknown): string => {
    if (item === null) return "null"
    if (typeof item === "string") return JSON.stringify(text(item))
    if (typeof item === "boolean") return item ? "true" : "false"
    if (typeof item === "number") return JSON.stringify(sequence(item, Number.MIN_SAFE_INTEGER))
    if (typeof item !== "object" || seen.has(item)) fail(OperationCode.InvalidRequest, "not an acyclic JSON value")
    seen.add(item)
    let result: string
    if (Array.isArray(item)) result = `[${Array.from(item, (entry: unknown) => encode(entry)).join(",")}]`
    else {
      const proto: unknown = Object.getPrototypeOf(item)
      if (proto !== Object.prototype && proto !== null) fail(OperationCode.InvalidRequest, "not a JSON object")
      const object = item as Record<string, unknown>
      result = `{${Object.keys(object).sort().map((key) => `${JSON.stringify(text(key))}:${encode(object[key])}`).join(",")}}`
    }
    seen.delete(item)
    return result
  }
  return encode(value)
}

function normalized(value: unknown, mode: "body" | "trim" | "key"): string {
  const result = text(value)
  if (result.trim() === "" || mode === "trim" && result.trim() !== result || mode === "body" && result.trimEnd() !== result) fail(OperationCode.InvalidRequest, "text was not normalized before publication")
  if (mode === "body" && Buffer.byteLength(result) > BODY_LIMIT) fail(OperationCode.BodyTooLarge)
  return result
}

/** Harnesses whose own chat session ID can bind a teammate outside tmux. */
export const NATIVE_HARNESSES = [RuntimeBindingKind.Claude, RuntimeBindingKind.Codex, RuntimeBindingKind.OpenCode, RuntimeBindingKind.Antigravity] as const
/** Every chat binding kind: the harness chats plus a plain shell's `TTT_CHAT` (DEC-146). */
export const CHAT_KINDS = [...NATIVE_HARNESSES, RuntimeBindingKind.Shell] as const
export type ChatKind = (typeof CHAT_KINDS)[number]

/** One wait may last at most a day; a longer one is a configuration error, not a wait. */
const WAIT_SECONDS_LIMIT = 86_400

/** An optional input key: listed only when present, so the closed-shape check still rejects anything else. */
export function optional(input: unknown, key: string): string[] {
  return typeof input === "object" && input !== null && Object.hasOwn(input, key) ? [key] : []
}

export function parseRequest(value: unknown): RequestV1 {
  if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  const parsed = parseJson(value)
  const o = parseObject(parsed, ["v", "inputVersion", "resultVersion", "requestId", "incarnation", "configRevision", "caller", "op", "input"])
  if (o["v"] !== 1 || o["inputVersion"] !== 1 || o["resultVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const caller = parseObject(o["caller"], ["mode"])
  if (caller["mode"] !== "explicit") fail(OperationCode.InvalidRequest, "unsupported caller")
  const common = { v: 1, inputVersion: 1, resultVersion: 1, requestId: uuid(o["requestId"]), incarnation: uuid(o["incarnation"]), configRevision: digest(o["configRevision"]), caller: { mode: "explicit" } } as const
  const op = choice(o["op"], ["send", "reply", "broadcast", "read", "ack", "ack-all", "cancel", "wait", "wait-claim", "wait-finish", "register", "join", "leave", "rename", "session-create", "session-rename", "warnings", "thread-update"])
  let request: RequestV1
  switch (op) {
    case "send": case "reply": case "broadcast": {
      const fields = ["actor", "targets", "body", "priority", "replyExpected", "replaceKey", "ttlSeconds", "audit", ...optional(o["input"], "wait")]
      const root = ["subject", ...optional(o["input"], "thread")]
      const i = parseObject(o["input"], [...fields, ...(op === "reply" ? ["inReplyTo", "audience", ...optional(o["input"], "reopen")] : op === "broadcast" ? [...root, "audience"] : root)])
      const options: MessageOptions = {
        actor: actorRef(i["actor"]), targets: unique(array(i["targets"], actorRef), (target) => target.teammateId),
        body: normalized(i["body"], "body"), priority: choice(i["priority"], Object.values(MessagePriority)), replyExpected: boolean(i["replyExpected"]),
        replaceKey: nullable(i["replaceKey"], (key) => normalized(key, "key")), ttlSeconds: nullable(i["ttlSeconds"], (ttl) => sequence(ttl, 1, 2_592_000)), audit: audit(i["audit"]),
      }
      if (Object.hasOwn(i, "wait")) {
        const w = parseObject(i["wait"], ["waitId", "seconds"])
        options.wait = { waitId: uuid(w["waitId"]), seconds: sequence(w["seconds"], 1, WAIT_SECONDS_LIMIT) }
      }
      if (options.targets.length === 0 || options.targets.some((target) => target.teammateId === options.actor.teammateId)) fail(OperationCode.InvalidRequest, "empty or self audience")
      if (op === "reply") request = { ...common, op, input: { ...options, inReplyTo: messageId(i["inReplyTo"]),
        audience: choice(i["audience"], ["sender", "receiver", "both", "thread", "explicit"]), ...(Object.hasOwn(i, "reopen") ? { reopen: boolean(i["reopen"]) } : {}) } }
      else {
        const subject = nullable(i["subject"], (item) => normalized(item, "trim"))
        const thread = Object.hasOwn(i, "thread") ? { thread: i["thread"] === "reuse" ? "reuse" : messageId(i["thread"]) } : {}
        if (Object.hasOwn(i, "thread") && subject !== null) fail(OperationCode.InvalidRequest, "only a new thread takes a subject")
        if (op === "broadcast") request = { ...common, op, input: { ...options, ...thread, subject, audience: choice(i["audience"], ["explicit"]) } }
        else request = { ...common, op, input: { ...options, ...thread, subject } }
      }
      break
    }
    case "read": {
      const i = parseObject(o["input"], ["actor", "max", "latest", "only", "audit", ...optional(o["input"], "waitId")])
      const input = { actor: actorRef(i["actor"]), max: sequence(i["max"], 1, 1000), latest: boolean(i["latest"]), only: nullable(i["only"], (ids) => unique(array(ids, messageId), (id) => id)), audit: audit(i["audit"]) }
      request = { ...common, op, input: Object.hasOwn(i, "waitId") ? { ...input, waitId: uuid(i["waitId"]) } : input }
      break
    }
    case "wait": {
      const i = parseObject(o["input"], ["actor", "waitId", "timeoutSeconds", "policy"])
      const p = parseObject(i["policy"], ["seconds", "maxSeconds", "maxIdle"])
      const policy = { seconds: sequence(p["seconds"], 1, WAIT_SECONDS_LIMIT), maxSeconds: sequence(p["maxSeconds"], 1, WAIT_SECONDS_LIMIT), maxIdle: sequence(p["maxIdle"], 0, 1000) }
      const timeoutSeconds = nullable(i["timeoutSeconds"], (s) => sequence(s, 1, policy.maxSeconds))
      if (policy.seconds > policy.maxSeconds) fail(OperationCode.InvalidRequest, "wait base exceeds maximum")
      request = { ...common, op, input: { actor: actorRef(i["actor"]), waitId: uuid(i["waitId"]), timeoutSeconds, policy } }
      break
    }
    case "wait-claim": {
      const i = parseObject(o["input"], ["actor", "waitId"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), waitId: uuid(i["waitId"]) } }
      break
    }
    case "register": {
      const i = parseObject(o["input"], ["actor"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]) } }
      break
    }
    case "join": {
      const i = parseObject(o["input"], ["actor", "session", "teammate", "harness", "chat", "replace", "route", "bootId"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), session: newNameText(i["session"]), teammate: newNameText(i["teammate"]),
        harness: choice(i["harness"], CHAT_KINDS), chat: normalized(i["chat"], "key"), replace: boolean(i["replace"]),
        route: nullable(i["route"], text), bootId: nullable(i["bootId"], bootIdText) } }
      break
    }
    case "leave": {
      const i = parseObject(o["input"], ["actor", "handoff", "chat"])
      const handoff = nullable(i["handoff"], text)
      if (handoff !== null && !handoff.startsWith("/")) fail(OperationCode.InvalidRequest, "handoff path must be absolute")
      const chat = nullable(i["chat"], (value) => normalized(value, "key"))
      if (chat !== null && handoff !== null) fail(OperationCode.InvalidRequest, "a chat end stores no handoff")
      request = { ...common, op, input: { actor: actorRef(i["actor"]), handoff, chat } }
      break
    }
    case "rename": {
      const i = parseObject(o["input"], ["actor", "name"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), name: newNameText(i["name"]) } }
      break
    }
    case "session-create": {
      const i = parseObject(o["input"], ["actor", "name"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), name: newNameText(i["name"]) } }
      break
    }
    case "session-rename": {
      const i = parseObject(o["input"], ["actor", "from", "to"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), from: nameText(i["from"]), to: newNameText(i["to"]) } }
      break
    }
    case "warnings": {
      const i = parseObject(o["input"], ["actor", "warnSeconds", "bindingId", "maxBytes"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), warnSeconds: sequence(i["warnSeconds"], 1, 86_400), bindingId: nullable(i["bindingId"], uuid),
        maxBytes: nullable(i["maxBytes"], (value) => sequence(value, 0, RESULT_LIMIT)) } }
      break
    }
    case "thread-update": {
      const raw = o["input"]
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(OperationCode.InvalidRequest, "expected object")
      const action = choice((raw as Record<string, unknown>)["action"], ["title", "close", "reopen"])
      const i = parseObject(raw, ["actor", "threadId", "action", "title"])
      if (action !== "title" && i["title"] !== null) fail(OperationCode.InvalidRequest, "only a title update names a title")
      request = { ...common, op, input: { actor: actorRef(i["actor"]), threadId: anyId(i["threadId"]), action,
        title: action === "title" ? normalized(i["title"], "trim") : null } }
      break
    }
    case "wait-finish": {
      const i = parseObject(o["input"], ["actor", "waitId", "outcome"])
      request = { ...common, op, input: { actor: actorRef(i["actor"]), waitId: uuid(i["waitId"]), outcome: choice(i["outcome"], ["timed-out", "interrupted"]) } }
      break
    }
    case "ack": case "ack-all": {
      const i = parseObject(o["input"], ["actor", "note", "audit", op === "ack" ? "messageId" : "previousRequestId"])
      const input = { actor: actorRef(i["actor"]), note: nullable(i["note"], (item) => normalized(item, "trim")), audit: audit(i["audit"]) }
      request = op === "ack" ? { ...common, op, input: { ...input, messageId: messageId(i["messageId"]) } } : { ...common, op, input: { ...input, previousRequestId: nullable(i["previousRequestId"], uuid) } }
      break
    }
    case "cancel": {
      const i = parseObject(o["input"], ["actor", "selection", "audit", "previousRequestId"])
      const raw = i["selection"]
      if (typeof raw !== "object" || raw === null) fail(OperationCode.InvalidRequest)
      const selection = raw as Record<string, unknown>
      const kind = choice(selection["kind"], ["ids", "replace"])
      parseObject(selection, ["kind", kind === "ids" ? "messageIds" : "replaceKey"])
      const selected = kind === "ids" ? { kind, messageIds: unique(array(selection["messageIds"], anyId), (id) => id) } : { kind, replaceKey: normalized(selection["replaceKey"], "key") }
      if (selected.kind === "ids" && selected.messageIds.length === 0) fail(OperationCode.InvalidRequest)
      request = { ...common, op, input: { actor: actorRef(i["actor"]), selection: selected, audit: audit(i["audit"]), previousRequestId: nullable(i["previousRequestId"], uuid) } }
      break
    }
  }
  const wireBytes = Buffer.byteLength(canonicalJson({ ...request, callId: FRAME_UUID })) + 1
  if (wireBytes > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  return request
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(OperationCode.InvalidRequest, "expected object")
  return value as Record<string, unknown>
}

export function nameText(value: unknown): string {
  const result = text(value)
  if (!NAME_RE.test(result)) fail(OperationCode.InvalidRequest, "invalid name")
  return result
}

/** A name being given: `owner` is reserved for `ttt send owner` (any case). */
function newNameText(value: unknown): string {
  const result = nameText(value)
  if (result.toLowerCase() === OWNER) fail(OperationCode.InvalidRequest, "owner is reserved")
  return result
}

function digitText(value: unknown): string {
  const result = text(value)
  if (!/^\d+$/.test(result)) fail(OperationCode.InvalidRequest, "expected digits")
  return result
}

function bootIdText(value: unknown): string {
  const bootId = text(value)
  if (!/^[0-9a-f-]{36}$/i.test(bootId)) fail(OperationCode.InvalidRequest, "invalid boot ID")
  return bootId
}

/** The server generation part of the evidence. Malformed input is a request error, never an inferred identity. */
export function tmuxServerEvidence(value: unknown): TmuxServerEvidenceV1 {
  const server = parseObject(value, ["socketPath", "bootId", "pid", "startTime"])
  const socketPath = text(server["socketPath"])
  if (!socketPath.startsWith("/")) fail(OperationCode.InvalidRequest, "socket path must be absolute")
  return { socketPath, bootId: bootIdText(server["bootId"]), pid: sequence(server["pid"], 1), startTime: digitText(server["startTime"]) }
}

/** Exact TASK-18 evidence. Anything malformed is an invalid request, never an inferred identity. */
function tmuxEvidence(value: unknown): TmuxEvidenceV1 {
  const evidence = parseObject(value, ["version", "server", "session", "pane"])
  if (evidence["version"] !== 1) fail(OperationCode.UnsupportedVersion)
  const server = tmuxServerEvidence(evidence["server"])
  const session = parseObject(evidence["session"], ["id", "created"])
  const sessionId = text(session["id"])
  if (!/^\$\d+$/.test(sessionId)) fail(OperationCode.InvalidRequest, "invalid tmux session ID")
  const pane = parseObject(evidence["pane"], ["id", "windowId"])
  const paneId = text(pane["id"])
  if (!/^%\d+$/.test(paneId)) fail(OperationCode.InvalidRequest, "invalid tmux pane ID")
  const windowId = text(pane["windowId"])
  if (!/^@\d+$/.test(windowId)) fail(OperationCode.InvalidRequest, "invalid tmux window ID")
  return {
    version: 1,
    server,
    session: { id: sessionId, created: digitText(session["created"]) },
    pane: { id: paneId, windowId },
  }
}

function registrationClaim(value: unknown): RegistrationClaimV1 {
  const claim = record(value)
  const optional = ["absence", "live"].filter((key) => Object.hasOwn(claim, key))
  parseObject(claim, ["session", "teammate", "evidence", ...optional])
  const base: RegistrationClaimV1 = { session: nameText(claim["session"]), teammate: nameText(claim["teammate"]), evidence: tmuxEvidence(claim["evidence"]) }
  if (Object.hasOwn(claim, "absence")) base.absence = tmuxServerEvidence(claim["absence"])
  if (Object.hasOwn(claim, "live")) base.live = array(claim["live"], (item) => {
    const pane = text(item)
    if (!/^%\d+$/.test(pane)) fail(OperationCode.InvalidRequest, "invalid tmux pane ID")
    return pane
  })
  return base
}

/**
 * Parses a normal request plus optional registration intent. A claim-free request is byte-identical to
 * version 1; the extra field is semantic input and replay-compared after resolution.
 */
export function parseClaimedRequest(value: unknown): { request: RequestV1; registration: RegistrationV1 | null } {
  if (typeof value === "string" && Buffer.byteLength(value) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  const object = record(parseJson(value))
  if (!Object.hasOwn(object, "registration")) return { request: parseRequest(object), registration: null }
  const base = { ...object }
  delete base["registration"]
  const request = parseRequest(base)
  const raw = parseObject(object["registration"], ["actor", "targets"])
  const targets = array(raw["targets"], (item) => {
    const target = parseObject(item, ["position", "claim"])
    return { position: sequence(target["position"], 0), claim: registrationClaim(target["claim"]) }
  })
  const inputTargets = "targets" in request.input ? request.input.targets : []
  if (targets.some((target) => target.position >= inputTargets.length)) fail(OperationCode.InvalidRequest, "registration target position")
  if (new Set(targets.map((target) => target.position)).size !== targets.length) fail(OperationCode.InvalidRequest, "duplicate registration target")
  const registration: RegistrationV1 = { actor: registrationClaim(raw["actor"]), targets }
  if (Buffer.byteLength(canonicalJson({ ...request, registration, callId: FRAME_UUID })) + 1 > REQUEST_LIMIT) fail(OperationCode.FrameTooLarge)
  return { request, registration }
}

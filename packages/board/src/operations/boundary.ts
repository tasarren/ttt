import {
  BODY_LIMIT,
  CHAT_KINDS,
  FRAME_UUID,
  MessagePriority,
  OperationCode,
  REQUEST_LIMIT,
  RESULT_LIMIT,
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
  anyId,
  array,
  boolean,
  choice,
  digest,
  fail,
  messageId,
  nameText,
  newNameText,
  nullable,
  optional,
  parseJson,
  parseObject,
  sequence,
  text,
  unique,
  uuid,
} from "@ttt/engine"

/** Paged bulk operations: each page names the previous one, and only they may return a next request ID. */
export function isBulk<T extends { op: string }>(request: T): request is Extract<T, { op: "ack-all" | "cancel" }> {
  return request.op === "ack-all" || request.op === "cancel"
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

function normalized(value: unknown, mode: "body" | "trim" | "key"): string {
  const result = text(value)
  if (result.trim() === "" || mode === "trim" && result.trim() !== result || mode === "body" && result.trimEnd() !== result) fail(OperationCode.InvalidRequest, "text was not normalized before publication")
  if (mode === "body" && Buffer.byteLength(result) > BODY_LIMIT) fail(OperationCode.BodyTooLarge)
  return result
}

/** One wait may last at most a day; a longer one is a configuration error, not a wait. */
const WAIT_SECONDS_LIMIT = 86_400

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
      const options: MessageOptionsV1 = {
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
  const opt = ["absence", "live"].filter((key) => Object.hasOwn(claim, key))
  parseObject(claim, ["session", "teammate", "evidence", ...opt])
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

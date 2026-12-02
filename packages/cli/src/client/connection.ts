import { createHash, randomUUID } from "node:crypto"
import { createConnection } from "node:net"
import type { Socket } from "node:net"
import { join } from "node:path"
import { CHUNK_LIMIT, OperationCode, REQUEST_LIMIT, RESULT_LIMIT, SavedRecordErrorCode, bodyReferences, canonicalJson, decodeObserved, decodeRecordsResult, decodeResult, decodeRetained, isBulk, tmuxServerEvidence } from "@ttt/board"
import type { BodyReferenceV1, QueryV1, RecordsRequestV1, RegistrationV1, RequestV1, ResolvedRefsV1, TmuxServerEvidenceV1 } from "@ttt/board"
import { CliError, errorMessage } from "../cli-error.ts"
import { CHUNK_FRAME_LIMIT, CONNECTION_INPUT_LIMIT, CONNECTION_JOB_LIMIT, ControlError, PROGRESS_TIMEOUT_MS, TransportCode, isUuid, parseControlResponse } from "../protocol.ts"
import type { ControlResponse, StatusResponse } from "../protocol.ts"

/** A request may carry registration intent; the daemon returns the identities it resolved to. */
type ClaimedRequest = RequestV1 & { registration?: RegistrationV1 }
/** One application call. The caller supplies the exact request it persisted, so responses bind to it. */
export type ApiCall =
  | { type: "execute"; request: ClaimedRequest }
  | { type: "query"; query: QueryV1 }
  | { type: "lookup"; incarnation: string; requestId: string; request: ClaimedRequest | null }
  /** Park until another connection's commit, the timeout or drain. Has no effect on the store. */
  | { type: "watch"; timeoutMs: number }
  | { type: "records"; request: RecordsRequestV1 }
export type ApiOutcome =
  | { kind: "wake"; reason: "commit" | "timeout" | "drain" }
  | { kind: "result"; outcome: "committed" | "replay" | "observed"; requestId: string | null; incarnation: string; result: unknown; nextRequestId: string | null }
  | { kind: "missing"; requestId: string; incarnation: string }
  | { kind: "records"; op: string; result: unknown }
  | { kind: "error"; code: string; requestId: string | null; incarnation: string | null; detail?: TmuxServerEvidenceV1 }
type ConnectionCall = ApiCall | { type: "status" }
type ConnectionOutcome = ApiOutcome | { kind: "status"; status: StatusResponse }
/** Receives each validated body slice of a streamed result, in order. */
export type BodySink = (messageId: string, bytes: Buffer) => void | Promise<void>

type Stream = { streamId: string; metadataSha256: string; start: Extract<ApiOutcome, { kind: "result" }>; refs: BodyReferenceV1[]; body: number; offset: number; hash: ReturnType<typeof createHash>; decoder: TextDecoder }
type Pending = { call: ConnectionCall; callId: string; bytes: number; sink: BodySink | undefined; stream: Stream | null; timer: NodeJS.Timeout; resolve: (outcome: ConnectionOutcome) => void; reject: (error: Error) => void }

const CODES = new Set<string>([...Object.values(OperationCode), ...Object.values(SavedRecordErrorCode), ...Object.values(TransportCode)])
const HEADER = ["v", "callId", "requestId", "incarnation"] as const
const SHAPES: Record<string, readonly string[]> = {
  "result": [...HEADER, "outcome", "kind", "result", "nextRequestId"],
  "missing": [...HEADER, "outcome", "kind"],
  "wake": [...HEADER, "outcome", "kind", "reason"],
  "error": [...HEADER, "outcome", "kind", "code"],
  "result-start": [...HEADER, "outcome", "kind", "streamId", "result", "metadataSha256"],
  "result-chunk": [...HEADER, "kind", "streamId", "messageId", "offset", "data"],
  "result-end": [...HEADER, "kind", "streamId", "metadataSha256", "bodies"],
  "records": ["v", "callId", "kind", "op", "result"],
}

const OPTIONAL: Record<string, readonly string[]> = { "result": ["resolved"], "result-start": ["resolved"], "error": ["detail"] }

function invalid(message: string): never { throw new CliError(`invalid daemon frame: ${message}`, 4) }
function closed(frame: Record<string, unknown>, kind: string): void {
  const keys = SHAPES[kind] ?? invalid(`unknown kind ${kind}`)
  const allowed = new Set([...keys, ...(OPTIONAL[kind] ?? [])])
  if (Object.keys(frame).some((key) => !allowed.has(key)) || keys.some((key) => !Object.hasOwn(frame, key))) invalid(`${kind} fields`)
}
function ref(value: unknown): { sessionId: string; teammateId: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("resolved ref")
  const o = value as Record<string, unknown>
  if (Object.keys(o).length !== 2 || !isUuid(o["sessionId"]) || !isUuid(o["teammateId"])) invalid("resolved ref")
  return { sessionId: o["sessionId"], teammateId: o["teammateId"] }
}
function resolvedRefs(value: unknown): ResolvedRefsV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("resolved")
  const o = value as Record<string, unknown>
  if (Object.keys(o).length !== 2 || !Array.isArray(o["targets"])) invalid("resolved")
  return { actor: ref(o["actor"]), targets: o["targets"].map((target: unknown) => ref(target)) }
}
function claimed(call: ConnectionCall): RegistrationV1 | null {
  const request = call.type === "query" || call.type === "watch" || call.type === "status" ? null : call.request
  return request !== null && "registration" in request ? request.registration ?? null : null
}
/** Replace a claimed request's placeholder identities with the concrete refs the daemon committed. */
function concrete(request: ClaimedRequest, resolved: ResolvedRefsV1): RequestV1 {
  const { registration: _registration, ...rest } = request
  const input = "targets" in request.input
    ? { ...request.input, actor: resolved.actor, targets: resolved.targets }
    : { ...request.input, actor: resolved.actor }
  return { ...rest, input } as RequestV1
}
function bound(call: ConnectionCall): { requestId: string | null; incarnation: string | null } {
  switch (call.type) {
    case "watch": return { requestId: null, incarnation: null }
    case "execute": return { requestId: call.request.requestId, incarnation: call.request.incarnation }
    case "query": return { requestId: null, incarnation: call.query.incarnation }
    case "lookup": return { requestId: call.requestId, incarnation: call.incarnation }
    case "records": return { requestId: null, incarnation: "" }
    case "status": return { requestId: null, incarnation: null }
  }
}

/**
 * Validate a complete retained/observed result against the call before success is reported.
 * Retained results use Board's decoder bound to the persisted request. The commit time is taken from the
 * result itself; the decoder then checks every timestamp agrees with it.
 */
function decodeFor(call: ConnectionCall, result: unknown, nextRequestId: unknown, resolved: ResolvedRefsV1 | null): void {
  const registration = claimed(call)
  if (registration !== null && resolved === null) invalid("missing resolved")
  const withResolved = (request: ClaimedRequest): RequestV1 => registration === null || resolved === null ? request : concrete(request, resolved)
  const decode = (): string => {
    switch (call.type) {
      case "watch": return invalid("result for watch")
      case "query": return decodeObserved(result, call.query).op
      case "execute": return decodeResult(result, withResolved(call.request), committedAt(result)).op
      case "lookup": return (call.request === null ? decodeRetained(result) : decodeResult(result, withResolved(call.request), committedAt(result))).op
      case "records": return invalid("records result outside its frame")
      case "status": return invalid("result for status")
    }
  }
  let op: string
  try { op = decode() } catch(error) { invalid(`result: ${errorMessage(error)}`) }
  if (nextRequestId !== null && (call.type === "query" || !isUuid(nextRequestId) || !isBulk({ op }))) invalid("nextRequestId")
}
const EMPTY_SHA256 = createHash("sha256").digest("hex")
/** Padded base64 length of the largest raw chunk. */
const CHUNK_BASE64_LIMIT = 4 * Math.ceil(CHUNK_LIMIT / 3)
function skipEmpty(stream: Stream): void {
  for (let ref = stream.refs[stream.body]; ref?.bytes === 0; ref = stream.refs[stream.body]) {
    if (ref.sha256 !== EMPTY_SHA256) invalid("empty body digest")
    stream.body++
  }
}
/**
 * The client does not know the commit time; send/read results carry it (message timestamp, item readAt) and
 * the decoder checks every related field agrees. ACK, bulk and empty-read decoding never compare it.
 */
function committedAt(result: unknown): string {
  const data = (result as { data?: { message?: { timestamp?: unknown }; items?: { receipt?: { readAt?: unknown } }[] } }).data
  const stamp = data?.message?.timestamp ?? data?.items?.[0]?.receipt?.readAt
  return typeof stamp === "string" ? stamp : new Date(0).toISOString()
}

/** A persistent client socket. Calls correlate by callId; any loss or timeout leaves pending outcomes unknown, never resent. */
export class DaemonConnection {
  private readonly socket: Socket
  private readonly pending = new Map<string, Pending>()
  private buffer: Buffer[] = []
  private bytes = 0
  /** Encoded request bytes of outstanding calls, released when each call settles. */
  private sent = 0
  private failure: Error | null = null

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on("data", (chunk: Buffer) => {
      socket.pause()
      void this.receive(chunk).catch((error: unknown) => {
        this.fail(error instanceof Error ? error : new Error(String(error)))
      }).finally(() => { if (this.failure === null) socket.resume() })
    })
    socket.on("error", (error) => { this.fail(new CliError(`daemon connection failed: ${error.message}; pending outcomes are unknown`, 3)) })
    socket.on("close", () => { this.fail(new CliError("daemon connection closed; pending outcomes are unknown", 3)) })
  }

  static open(home: string): Promise<DaemonConnection> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(join(home, "run", "ttt.sock"))
      const timer = setTimeout(() => { socket.destroy(); reject(new CliError("daemon connect timed out", 4)) }, PROGRESS_TIMEOUT_MS)
      socket.once("connect", () => { clearTimeout(timer); socket.off("error", reject); resolve(new DaemonConnection(socket)) })
      socket.once("error", (error) => { clearTimeout(timer); reject(error) })
    })
  }

  /**
   * Send one call with a fresh callId. Resolves only with a validated outcome; a streamed result resolves after
   * its end record. The call is copied before encoding, so later caller mutation cannot change what is bound.
   * Outstanding calls follow the daemon's per-connection job and input limits; an unsent call over them is a
   * definite refusal (exit 1), never an unknown outcome.
   */
  call(input: ApiCall, sink?: BodySink): Promise<ApiOutcome> {
    return this.send(input, sink) as Promise<ApiOutcome>
  }

  /** Query daemon status on this exact socket before sending snapshot-bound API or records calls. */
  async status(): Promise<StatusResponse> {
    const outcome = await this.send({ type: "status" })
    if (outcome.kind !== "status") throw new CliError("daemon returned an unexpected status outcome", 4)
    return outcome.status
  }

  private send(input: ConnectionCall, sink?: BodySink): Promise<ConnectionOutcome> {
    if (this.failure !== null) return Promise.reject(this.failure)
    const call = structuredClone(input)
    const callId = randomUUID()
    let frame: string
    switch (call.type) {
      case "execute": frame = canonicalJson({ ...call.request, callId }); break
      case "query": frame = canonicalJson({ ...call.query, callId }); break
      case "lookup": frame = canonicalJson({ v: 1, callId, incarnation: call.incarnation, op: "result", input: { requestId: call.requestId } }); break
      case "watch": frame = canonicalJson({ v: 1, callId, op: "watch", timeoutMs: call.timeoutMs }); break
      case "records": frame = canonicalJson({ ...call.request, callId }); break
      case "status": frame = canonicalJson({ v: 1, callId, op: "status" }); break
    }
    const bytes = Buffer.byteLength(frame) + 1
    if (bytes > REQUEST_LIMIT) return Promise.reject(new CliError("request frame exceeds the daemon limit", 2))
    if (this.pending.size >= CONNECTION_JOB_LIMIT || this.sent + bytes > CONNECTION_INPUT_LIMIT) {
      return Promise.reject(new CliError("too many outstanding daemon calls on this connection; nothing was sent", 1))
    }
    this.sent += bytes
    return new Promise((resolve, reject) => {
      const pending: Pending = { call, callId, bytes, sink, stream: null, timer: this.deadline(call), resolve, reject }
      this.pending.set(callId, pending)
      this.socket.write(`${frame}\n`)
    })
  }

  close(): void { this.socket.destroy() }

  /** No answer or stream progress within 5 s: the outcome is unknown. Report the key; never resend. */
  private deadline(call: ConnectionCall): NodeJS.Timeout {
    const { requestId } = bound(call)
    const limit = PROGRESS_TIMEOUT_MS + (call.type === "watch" ? call.timeoutMs : 0)
    return setTimeout(() => {
      this.fail(new CliError(`daemon did not answer within ${limit} ms; outcome unknown${requestId === null ? "" : ` for request ${requestId}`}`, 3))
    }, limit)
  }

  private async receive(chunk: Buffer): Promise<void> {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline + 1
      // Count the LF: a frame is at most RESULT_LIMIT bytes including its separator.
      if (this.bytes + end - start > RESULT_LIMIT) { this.fail(new CliError("oversized daemon frame", 4)); return }
      this.buffer.push(chunk.subarray(start, newline < 0 ? end : newline))
      this.bytes += end - start
      if (newline < 0) return
      start = end
      const size = this.bytes
      const bytes = Buffer.concat(this.buffer)
      this.buffer = []
      this.bytes = 0
      try { await this.deliver(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown, size, bytes) } catch(error) {
        this.fail(error instanceof CliError ? error : new CliError(`invalid daemon frame: ${errorMessage(error)}`, 4))
        return
      }
      if (this.failure !== null) return
    }
  }

  private async deliver(value: unknown, size: number, bytes: Buffer): Promise<void> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("not an object")
    const frame = value as Record<string, unknown>
    if (frame["v"] !== 1) invalid("version")
    const kind = typeof frame["kind"] === "string" ? frame["kind"] : invalid("kind")
    // An uncorrelated rejection means the daemon could not read a frame; it closes the connection next.
    if (frame["callId"] === null && kind === "error") {
      closed(frame, kind)
      throw new CliError(`daemon refused the connection: ${String(frame["code"])}`, 4)
    }
    const pending = typeof frame["callId"] === "string" ? this.pending.get(frame["callId"]) : undefined
    if (pending === undefined) invalid("unknown callId")
    if (pending.call.type === "status") {
      let response: ControlResponse
      try { response = parseControlResponse(bytes, pending.callId) } catch(error) {
        invalid(error instanceof ControlError ? `control ${error.code}` : errorMessage(error))
      }
      if (response.kind !== "status") throw new CliError(response.kind === "error" ? response.code : "invalid status response", 4)
      this.settle(pending, { kind: "status", status: response })
      return
    }
    closed(frame, kind)
    if (kind === "records") {
      if (pending.call.type !== "records" || frame["op"] !== pending.call.request.op) invalid("records response")
      this.settle(pending, { kind: "records", op: pending.call.request.op, result: decodeRecordsResult(pending.call.request.op, frame["result"]) })
      return
    }
    const expect = bound(pending.call)
    if (kind === "error" && pending.call.type === "records") {
      if (frame["outcome"] !== "rejected" || typeof frame["code"] !== "string" || !CODES.has(frame["code"])) invalid("error")
      this.settle(pending, { kind: "error", code: frame["code"], requestId: null, incarnation: null })
      return
    }
    if (kind === "error") {
      if (frame["outcome"] !== "rejected" || typeof frame["code"] !== "string" || !CODES.has(frame["code"])) invalid("error")
      if (frame["detail"] !== undefined && frame["code"] !== OperationCode.IdentityUncertain) invalid("error detail")
      // This client only sends valid IDs, and the daemon echoes every valid supplied ID, so a correlated error matches exactly.
      if (frame["requestId"] !== expect.requestId || frame["incarnation"] !== expect.incarnation) invalid("error correlation")
      if (pending.stream !== null) invalid("error inside stream")
      const detail = frame["detail"] === undefined ? undefined : tmuxServerEvidence(frame["detail"])
      this.settle(pending, { kind: "error", code: frame["code"], requestId: expect.requestId, incarnation: expect.incarnation, ...(detail === undefined ? {} : { detail }) })
      return
    }
    if (frame["requestId"] !== expect.requestId || frame["incarnation"] !== expect.incarnation) invalid("correlation")
    const resolved = frame["resolved"] === undefined ? null : resolvedRefs(frame["resolved"])
    const outcome = frame["outcome"]
    if (kind === "wake" || pending.call.type === "watch") {
      const reason = frame["reason"]
      if (kind !== "wake" || pending.call.type !== "watch" || outcome !== "observed" || (reason !== "commit" && reason !== "timeout" && reason !== "drain")) invalid("wake")
      this.settle(pending, { kind: "wake", reason })
      return
    }
    const incarnation = expect.incarnation ?? invalid("correlation")
    const allowed = pending.call.type === "execute" ? outcome === "committed" || outcome === "replay" : outcome === "observed"
    switch (kind) {
      case "missing":
        if (pending.call.type !== "lookup" || outcome !== "observed" || pending.stream !== null) invalid("missing")
        this.settle(pending, { kind: "missing", requestId: pending.call.requestId, incarnation: pending.call.incarnation })
        return
      case "result": {
        if (!allowed || pending.stream !== null) invalid("result")
        decodeFor(pending.call, frame["result"], frame["nextRequestId"], resolved)
        if (bodyReferences(frame["result"]).length !== 0) invalid("inline result has body references")
        this.settle(pending, { kind: "result", outcome: outcome as "committed", requestId: expect.requestId, incarnation, result: frame["result"], nextRequestId: frame["nextRequestId"] as string | null })
        return
      }
      case "result-start": {
        if (!allowed || pending.stream !== null || pending.sink === undefined || !isUuid(frame["streamId"])) invalid("result-start")
        decodeFor(pending.call, frame["result"], null, resolved)
        const metadataSha256 = createHash("sha256").update(canonicalJson(frame["result"])).digest("hex")
        const refs = bodyReferences(frame["result"])
        if (frame["metadataSha256"] !== metadataSha256 || refs.length === 0) invalid("result-start metadata")
        pending.stream = { streamId: frame["streamId"], metadataSha256, refs, body: 0, offset: 0, hash: createHash("sha256"), decoder: new TextDecoder("utf-8", { fatal: true }),
          start: { kind: "result", outcome: outcome as "committed", requestId: expect.requestId, incarnation, result: frame["result"], nextRequestId: null } }
        skipEmpty(pending.stream)
        this.progress(pending)
        return
      }
      case "result-chunk": {
        const stream = pending.stream ?? invalid("chunk without stream")
        const ref = stream.refs[stream.body] ?? invalid("extra chunk")
        const data = typeof frame["data"] === "string" ? frame["data"] : invalid("chunk data")
        // Bound the frame and encoded text before decoding anything.
        if (size > CHUNK_FRAME_LIMIT || data.length > CHUNK_BASE64_LIMIT) invalid("chunk size")
        const bytes = Buffer.from(data, "base64")
        if (frame["streamId"] !== stream.streamId || frame["messageId"] !== ref.messageId || frame["offset"] !== stream.offset
          || bytes.toString("base64") !== data || bytes.length === 0 || bytes.length > CHUNK_LIMIT || stream.offset + bytes.length > ref.bytes) invalid("chunk")
        stream.hash.update(bytes)
        stream.decoder.decode(bytes, { stream: true })
        stream.offset += bytes.length
        if (stream.offset === ref.bytes) this.nextBody(stream)
        try { await pending.sink?.(ref.messageId, bytes) } catch(error) {
          // Output failure is not a daemon frame fault; the committed outcome stays recoverable.
          throw error instanceof CliError ? error : new CliError(`output failed: ${errorMessage(error)}; recovery record retained`, 3)
        }
        // A timeout or connection loss during the sink already rejected this call; never revive it.
        if (this.failure !== null || this.pending.get(pending.callId) !== pending) return
        this.progress(pending)
        return
      }
      case "result-end": {
        const stream = pending.stream ?? invalid("end without stream")
        if (frame["streamId"] !== stream.streamId || frame["metadataSha256"] !== stream.metadataSha256 || stream.body !== stream.refs.length
          || canonicalJson(frame["bodies"]) !== canonicalJson(stream.refs.map(({ messageId, bytes, sha256 }) => ({ messageId, bytes, sha256 })))) invalid("result-end")
        this.settle(pending, stream.start)
        return
      }
    }
    invalid(`unexpected ${kind}`)
  }

  /** Complete one body: UTF-8 and digest must match. Empty bodies that follow have no chunks. */
  private nextBody(stream: Stream): void {
    stream.decoder.decode()
    if (stream.hash.digest("hex") !== stream.refs[stream.body]!.sha256) invalid("body digest")
    stream.body++
    stream.offset = 0
    stream.hash = createHash("sha256")
    skipEmpty(stream)
  }

  private progress(pending: Pending): void {
    clearTimeout(pending.timer)
    pending.timer = this.deadline(pending.call)
  }

  private settle(pending: Pending, outcome: ConnectionOutcome): void {
    clearTimeout(pending.timer)
    this.pending.delete(pending.callId)
    this.sent -= pending.bytes
    pending.resolve(outcome)
  }

  private fail(error: Error): void {
    this.failure ??= error
    this.socket.destroy()
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(this.failure) }
    this.pending.clear()
    this.sent = 0
  }
}

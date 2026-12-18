import { createHash, randomUUID } from "node:crypto"

import {
  CHUNK_LIMIT,
  CliError,
  OperationCode,
  OperationError,
  SavedRecordError,
  SavedRecordErrorCode,
  errorMessage,
} from "@ttt/core"
import type {
  BodyReferenceV1,
  BodySink,
  ClientTransport,
  ConfigResponse,
  DaemonClient,
  ObservedResultV1,
  OperationReply,
  QueryV1,
  RecordsClient,
  RecordsRequestV1,
  RegistrationV1,
  RequestV1,
  ResolvedRefsV1,
  RetainedResultV1,
  SavedLayout,
  SavedSessionRecord,
  StatusResponse,
  SubscribeFilter,
} from "@ttt/core"
import type { EventEnvelope, Unsubscribe } from "@ttt/events"

import { createTransport } from "./transport.ts"
import type { TransportOptions } from "./transport.ts"

const CALL_TIMEOUT_MS = 10_000
const EMPTY_SHA256 = createHash("sha256").digest("hex")
const CHUNK_BASE64_LIMIT = 4 * Math.ceil(CHUNK_LIMIT / 3)

interface StreamState {
  streamId: string
  metadataSha256: string
  outcome: "committed" | "replay" | "observed"
  requestId: string | null
  incarnation: string
  result: unknown
  resolved: ResolvedRefsV1 | null
  refs: BodyReferenceV1[]
  bodyIndex: number
  offset: number
  hash: ReturnType<typeof createHash>
  decoder: TextDecoder
}

interface PendingCall {
  callId: string
  sink: BodySink | undefined
  stream: StreamState | null
  timer: NodeJS.Timeout
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
}

function collectBodyReferences(value: unknown): BodyReferenceV1[] {
  const found: BodyReferenceV1[] = []
  const visit = (item: unknown): void => {
    if (typeof item !== "object" || item === null) return
    if (Array.isArray(item)) {
      for (const child of item) visit(child)
      return
    }
    const obj = item as Record<string, unknown>
    if (
      obj["kind"] === "reference"
      && typeof obj["messageId"] === "string"
      && typeof obj["bytes"] === "number"
      && typeof obj["sha256"] === "string"
    ) {
      found.push({
        kind: "reference",
        messageId: obj["messageId"],
        bytes: obj["bytes"],
        sha256: obj["sha256"],
      })
      return
    }
    for (const child of Object.values(obj)) visit(child)
  }
  visit(value)
  return found
}

function isEnvelope(value: unknown): value is EventEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return typeof obj["type"] === "string" && typeof obj["timestamp"] === "string" && typeof obj["source"] === "string" && Object.hasOwn(obj, "payload")
}

function skipEmptyBodies(stream: StreamState): void {
  for (let ref = stream.refs[stream.bodyIndex]; ref?.bytes === 0; ref = stream.refs[stream.bodyIndex]) {
    if (ref.sha256 !== EMPTY_SHA256) throw new CliError("invalid daemon stream: empty body digest mismatch", 4)
    stream.bodyIndex++
  }
}

/**
 * High-level daemon client over any `ClientTransport` (Unix domain socket or remote WebSocket).
 * Zero dependency on `@ttt/engine`, `@ttt/board`, `@ttt/daemon`, `@ttt/tmux`, or `@ttt/harnesses`.
 */
export class TttDaemonClient implements DaemonClient {
  private readonly transport: ClientTransport
  private readonly pending = new Map<string, PendingCall>()
  private readonly subscribers = new Map<string, (envelope: EventEnvelope) => void | Promise<void>>()
  private readonly unsubFrame: Unsubscribe
  private readonly unsubClose: Unsubscribe
  private frameQueue: Promise<void> = Promise.resolve()
  private closed = false

  constructor(transport: ClientTransport) {
    this.transport = transport
    this.unsubFrame = transport.onFrame((raw) => {
      this.frameQueue = this.frameQueue.then(() => this.onFrame(raw))
    })
    this.unsubClose = transport.onClose((error) => {
      this.frameQueue = this.frameQueue.then(() => {
        this.failAll(error ?? new CliError("daemon connection closed", 4))
      })
    })
  }

  async status(): Promise<StatusResponse> {
    const callId = randomUUID()
    const frame = await this.request(callId, { v: 1, callId, op: "status" })
    if (frame["kind"] === "status") return frame as unknown as StatusResponse
    throw this.frameError(frame)
  }

  async config(): Promise<ConfigResponse> {
    const callId = randomUUID()
    const frame = await this.request(callId, { v: 1, callId, op: "config" })
    if (frame["kind"] === "config") return frame as unknown as ConfigResponse
    throw this.frameError(frame)
  }

  async stop(instanceId: string): Promise<void> {
    const callId = randomUUID()
    const frame = await this.request(callId, { v: 1, callId, op: "stop", instanceId })
    if (frame["kind"] === "stop") return
    throw this.frameError(frame)
  }

  async execute(
    request: RequestV1 & { registration?: RegistrationV1 },
    sink?: BodySink,
  ): Promise<OperationReply> {
    const callId = randomUUID()
    const frame = await this.request(callId, { ...request, callId }, sink)
    if (frame["kind"] === "result") {
      const result = frame["result"] as RetainedResultV1
      return {
        outcome: frame["outcome"] === "replay" ? "replay" : "committed",
        result,
        resultText: JSON.stringify(result),
        nextRequestId: typeof frame["nextRequestId"] === "string" ? frame["nextRequestId"] : null,
        resolved: (frame["resolved"] as ResolvedRefsV1 | undefined) ?? null,
      }
    }
    throw this.frameError(frame)
  }

  async query(query: QueryV1, sink?: BodySink): Promise<ObservedResultV1> {
    const callId = query.callId
    const frame = await this.request(callId, query, sink)
    if (frame["kind"] === "result") {
      return frame["result"] as ObservedResultV1
    }
    throw this.frameError(frame)
  }

  async lookup(
    incarnation: string,
    requestId: string,
    sink?: BodySink,
  ): Promise<{ kind: "result"; outcome: "committed" | "replay"; result: RetainedResultV1; nextRequestId: string | null } | { kind: "missing" }> {
    const callId = randomUUID()
    const frame = await this.request(callId, { v: 1, callId, incarnation, op: "result", input: { requestId } }, sink)
    if (frame["kind"] === "missing") return { kind: "missing" }
    if (frame["kind"] === "result") {
      return {
        kind: "result",
        outcome: frame["outcome"] === "replay" ? "replay" : "committed",
        result: frame["result"] as RetainedResultV1,
        nextRequestId: typeof frame["nextRequestId"] === "string" ? frame["nextRequestId"] : null,
      }
    }
    throw this.frameError(frame)
  }

  async records(request: RecordsRequestV1): Promise<unknown> {
    const callId = randomUUID()
    const wire = toBoardRecordsWire(request)
    const frame = await this.request(callId, { ...wire, v: 1, recordsVersion: 1, callId })
    if (frame["kind"] === "records") return frame["result"]
    throw this.frameError(frame)
  }

  async watch(timeoutMs: number): Promise<"commit" | "timeout" | "drain"> {
    const callId = randomUUID()
    const frame = await this.request(
      callId,
      { v: 1, callId, op: "watch", timeoutMs },
      undefined,
      timeoutMs + CALL_TIMEOUT_MS,
    )
    if (frame["kind"] === "wake" && (frame["reason"] === "commit" || frame["reason"] === "timeout" || frame["reason"] === "drain")) {
      return frame["reason"]
    }
    throw this.frameError(frame)
  }

  async subscribe(
    filter?: SubscribeFilter,
    handler?: (envelope: EventEnvelope) => void | Promise<void>,
  ): Promise<Unsubscribe> {
    const callId = randomUUID()
    const subId = callId
    if (handler !== undefined) this.subscribers.set(subId, handler)
    try {
      const frame = await this.request(callId, {
        v: 1,
        callId,
        op: "subscribe",
        ...(filter?.types === undefined ? {} : { types: [...filter.types] }),
      })
      if (frame["kind"] !== "subscribed") {
        this.subscribers.delete(subId)
        throw this.frameError(frame)
      }
    } catch(error) {
      this.subscribers.delete(subId)
      throw error
    }
    return () => {
      this.subscribers.delete(subId)
      if (!this.closed) {
        const unsubCallId = randomUUID()
        void this.transport.send(JSON.stringify({ v: 1, callId: unsubCallId, op: "unsubscribe", subscriptionId: subId })).catch(() => {})
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unsubFrame()
    this.unsubClose()
    this.failAll(new CliError("daemon client closed", 4))
    await this.transport.close()
  }

  private request(
    callId: string,
    payload: Record<string, unknown>,
    sink?: BodySink,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new CliError("daemon client is closed", 4))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        reject(new CliError("daemon call timed out", 4))
      }, timeoutMs)
      this.pending.set(callId, { callId, sink, stream: null, timer, resolve, reject })
      void this.transport.send(JSON.stringify(payload)).catch((error: unknown) => {
        const entry = this.pending.get(callId)
        if (entry === undefined) return
        this.pending.delete(callId)
        clearTimeout(entry.timer)
        reject(error instanceof Error ? error : new Error(errorMessage(error)))
      })
    })
  }

  private async onFrame(raw: string): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.failAll(new CliError("invalid JSON frame from daemon", 4))
      return
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.failAll(new CliError("non-object frame from daemon", 4))
      return
    }
    const frame = parsed as Record<string, unknown>

    if (frame["kind"] === "event") {
      if (!isEnvelope(frame["envelope"])) return
      const subId = typeof frame["subscriptionId"] === "string" ? frame["subscriptionId"] : undefined
      if (subId !== undefined) {
        const handler = this.subscribers.get(subId)
        if (handler !== undefined) {
          try {
            await handler(frame["envelope"])
          } catch {
            // Isolate subscriber errors from client transport.
          }
        }
        return
      }
      for (const handler of Array.from(this.subscribers.values())) {
        try {
          await handler(frame["envelope"])
        } catch {
          // Isolate subscriber errors from client transport.
        }
      }
      return
    }

    const callId = typeof frame["callId"] === "string" ? frame["callId"] : null
    if (callId === null) return
    const entry = this.pending.get(callId)
    if (entry === undefined) return

    if (frame["kind"] === "result-start") {
      const refs = collectBodyReferences(frame["result"])
      const stream: StreamState = {
        streamId: typeof frame["streamId"] === "string" ? frame["streamId"] : "",
        metadataSha256: typeof frame["metadataSha256"] === "string" ? frame["metadataSha256"] : "",
        outcome: frame["outcome"] === "replay" ? "replay" : frame["outcome"] === "observed" ? "observed" : "committed",
        requestId: typeof frame["requestId"] === "string" ? frame["requestId"] : null,
        incarnation: typeof frame["incarnation"] === "string" ? frame["incarnation"] : "",
        result: frame["result"],
        resolved: (frame["resolved"] as ResolvedRefsV1 | undefined) ?? null,
        refs,
        bodyIndex: 0,
        offset: 0,
        hash: createHash("sha256"),
        decoder: new TextDecoder("utf-8", { fatal: true }),
      }
      try {
        skipEmptyBodies(stream)
        entry.stream = stream
      } catch(error) {
        const msg = error instanceof CliError ? error : new CliError(`invalid daemon stream: ${errorMessage(error)}`, 4)
        this.rejectEntry(entry, msg)
      }
      return
    }

    if (frame["kind"] === "result-chunk") {
      const stream = entry.stream
      if (stream === null || frame["streamId"] !== stream.streamId) {
        this.rejectEntry(entry, new CliError("unexpected daemon stream chunk", 4))
        return
      }
      const ref = stream.refs[stream.bodyIndex]
      const data = typeof frame["data"] === "string" ? frame["data"] : ""
      if (ref === undefined || frame["messageId"] !== ref.messageId || frame["offset"] !== stream.offset || data.length > CHUNK_BASE64_LIMIT) {
        this.rejectEntry(entry, new CliError("invalid daemon stream chunk", 4))
        return
      }
      try {
        const bytes = Buffer.from(data, "base64")
        stream.hash.update(bytes)
        stream.decoder.decode(bytes, { stream: stream.offset + bytes.length < ref.bytes })
        stream.offset += bytes.length
        if (entry.sink !== undefined) await entry.sink(ref.messageId, bytes)
        if (stream.offset === ref.bytes) {
          stream.decoder.decode()
          if (stream.hash.digest("hex") !== ref.sha256) {
            throw new CliError("daemon stream body digest mismatch", 4)
          }
          stream.bodyIndex++
          stream.offset = 0
          stream.hash = createHash("sha256")
          stream.decoder = new TextDecoder("utf-8", { fatal: true })
          skipEmptyBodies(stream)
        }
      } catch(error) {
        const msg = error instanceof CliError ? error : new CliError(`invalid daemon stream: ${errorMessage(error)}`, 4)
        this.rejectEntry(entry, msg)
      }
      return
    }

    if (frame["kind"] === "result-end") {
      const stream = entry.stream
      if (stream === null || frame["streamId"] !== stream.streamId || stream.bodyIndex !== stream.refs.length) {
        this.rejectEntry(entry, new CliError("incomplete daemon body stream", 4))
        return
      }
      this.resolveEntry(entry, {
        kind: "result",
        outcome: stream.outcome,
        requestId: stream.requestId,
        incarnation: stream.incarnation,
        result: stream.result,
        nextRequestId: null,
        ...(stream.resolved === null ? {} : { resolved: stream.resolved }),
      })
      return
    }

    this.resolveEntry(entry, frame)
  }

  private frameError(frame: Record<string, unknown>): Error {
    const code = typeof frame["code"] === "string" ? frame["code"] : "INTERNAL"
    if (Object.values(OperationCode).some((known) => known === code)) {
      return new OperationError(code as OperationCode, code, frame["detail"] === undefined ? undefined : { detail: frame["detail"] })
    }
    if (Object.values(SavedRecordErrorCode).some((known) => known === code)) {
      return new SavedRecordError(code as SavedRecordErrorCode, code)
    }
    return new CliError(`daemon refused call: ${code}`, 4)
  }

  private resolveEntry(entry: PendingCall, frame: Record<string, unknown>): void {
    this.pending.delete(entry.callId)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  private rejectEntry(entry: PendingCall, error: Error): void {
    this.pending.delete(entry.callId)
    clearTimeout(entry.timer)
    entry.reject(error)
  }

  private failAll(error: Error): void {
    this.closed = true
    for (const entry of Array.from(this.pending.values())) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    this.subscribers.clear()
  }
}

function toBoardRecordsWire(request: RecordsRequestV1): { op: string; input: Record<string, unknown> } {
  switch (request.op) {
    case "layout-list": return { op: "layout.list", input: {} }
    case "layout-get": return { op: "layout.get", input: { name: request.name } }
    case "layout-put": return { op: "layout.put", input: { name: request.name, ...request.input } }
    case "layout-delete": return { op: "layout.delete", input: { name: request.name } }
    case "session-get": return { op: "record.get", input: { session: request.session } }
    case "session-put": return { op: "record.put", input: { session: request.session, ...request.input } }
  }
}

/** High-level RecordsClient over a `DaemonClient`. */
export function createRecordsClient(client: DaemonClient): RecordsClient {
  const readLayout = async(name: string): Promise<SavedLayout | undefined> => {
    try {
      return ((await client.records({ op: "layout-get", name })) as { layout: SavedLayout }).layout
    } catch(error) {
      if (error instanceof SavedRecordError && error.code === SavedRecordErrorCode.NotFound) return undefined
      throw error
    }
  }

  const readSessionRecord = async(session: string): Promise<SavedSessionRecord | undefined> => {
    try {
      return ((await client.records({ op: "session-get", session })) as { record: SavedSessionRecord }).record
    } catch(error) {
      if (error instanceof SavedRecordError && error.code === SavedRecordErrorCode.NotFound) return undefined
      throw error
    }
  }

  return {
    readLayout,
    readSessionRecord,
    async layoutNames(): Promise<string[]> {
      const result = (await client.records({ op: "layout-list" })) as { layouts: SavedLayout[] }
      return result.layouts.map((layout) => layout.name)
    },
    async saveLayout(
      name: string,
      input: { content: string; data: string; sourceSession?: string },
      force: boolean,
    ): Promise<SavedLayout> {
      const current = force ? await readLayout(name) : undefined
      const result = (await client.records({
        op: "layout-put",
        name,
        input: {
          version: 1,
          content: input.content,
          data: input.data,
          ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
          ...(current === undefined ? {} : { expectedRevision: current.revision }),
        },
      })) as { layout: SavedLayout }
      return result.layout
    },
    async saveSessionRecord(
      session: string,
      input: { content: string; data: string },
      force: boolean,
    ): Promise<SavedSessionRecord> {
      const current = force ? await readSessionRecord(session) : undefined
      const result = (await client.records({
        op: "session-put",
        session,
        input: {
          version: 1,
          content: input.content,
          data: input.data,
          ...(current === undefined ? {} : { expectedRevision: current.revision }),
        },
      })) as { record: SavedSessionRecord }
      return result.record
    },
  }
}

/** Connect to a local Unix socket or remote WebSocket daemon and return a `TttDaemonClient`. */
export async function connectDaemon(options: TransportOptions): Promise<TttDaemonClient> {
  const transport = await createTransport(options)
  return new TttDaemonClient(transport)
}

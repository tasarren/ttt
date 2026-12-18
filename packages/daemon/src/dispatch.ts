import type { Duplex } from "node:stream"
import type { Worker } from "node:worker_threads"
import { CHUNK_LIMIT, DaemonEvent, OperationCode, REQUEST_LIMIT, RESULT_LIMIT } from "@ttt/core"
import type {
  DaemonEventMap,
  IdentityViewV1,
  MessageViewV1,
  ReceiptViewV1,
  SessionViewV1,
  ThreadAction,
  ThreadSummaryV1,
} from "@ttt/core"
import type { EventBus, EventEnvelope } from "@ttt/events"
import {
  CHUNK_FRAME_LIMIT, CONNECTION_INPUT_LIMIT, CONNECTION_LIMIT, CONNECTION_JOB_LIMIT, CONTROL_LIMIT, GLOBAL_INPUT_LIMIT, GLOBAL_JOB_LIMIT, GLOBAL_OUTPUT_LIMIT,
  PROGRESS_TIMEOUT_MS, SOCKET_OUTPUT_LIMIT, WATCH_LIMIT_MS, ControlCode, ControlError, TransportCode, controlProtocol, isUuid,
} from "./protocol.ts"
import type { ControlRequest, ControlResponse, JobDone, StreamPlan, WorkerJob } from "./protocol.ts"

type Connection = {
  /** Daemon-assigned socket ID; wire input can never supply it. */
  id: string; watch: Watch | null
  socket: Duplex; tail: Buffer | null; partial: Buffer[]; partialBytes: number; partialTimer: NodeJS.Timeout | undefined
  input: number; output: number; writes: number; stallTimer: NodeJS.Timeout | undefined
  jobs: number; calls: Set<string>; closed: boolean
  /** One control/rejection reply in flight, at most CONTROL_LIMIT bytes, in this socket's reserved slot. */
  reply: boolean
  /** Active event stream subscriptions: subscriptionId -> allowed event types (null = all). */
  subscriptions: Map<string, Set<string> | null>
}
/** One admitted call. Its job slot and callId stay held until its final frame is queued or dropped. */
type Call = { conn: Connection; callId: string; bytes: number; inputHeld: boolean }
/** One parked `watch`: a job slot and a small output reservation, no worker and no store access. */
type Watch = { callId: string; timer: NodeJS.Timeout }
export const WakeReason = { Commit: "commit", Timeout: "timeout", Drain: "drain" } as const
export type WakeReason = (typeof WakeReason)[keyof typeof WakeReason]
type Work =
  | { type: "execute" | "query" | "lookup"; value: unknown }
  | { type: "records"; value: unknown }
  | { type: "chunk"; plan: StreamPlan; body: number; offset: number }
  | { type: "end"; plan: StreamPlan }
type Job = { call: Call; reserved: number; work: Work }
type Lane = { queues: Map<Connection, Job[]>; idle: Worker[] }
type DispatchOptions = {
  instanceId: string; control: (request: ControlRequest) => ControlResponse; unavailable: () => TransportCode | null
  /** A writer job finished or a socket closed: active-delivery eligibility may have changed. */
  changed?: () => void
  /** Daemon event bus: every emitted envelope is fanned out to active `subscribe` connections. */
  bus?: EventBus<DaemonEventMap>
}

/** Node's socket read size; the largest piece one `data` event delivers. */
const READ_LIMIT = 64 * 1024
/**
 * Output totals include one CONTROL_LIMIT reply slot per possible connection. Application reservations
 * stop at the totals minus that headroom, so control and rejection replies always fit without overshoot.
 */
const REPLY_HEADROOM = CONNECTION_LIMIT * CONTROL_LIMIT
/** Output held by a parked watch for its one wake frame. */
const WAKE_LIMIT = 256

function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined
}
function readable(value: unknown): string | null { return isUuid(value) ? value : null }

/** Output a job needs before it may run: whole result, one chunk frame, or the known end frame. */
function need(work: Work): number {
  switch (work.type) {
    case "chunk": return CHUNK_FRAME_LIMIT
    case "end": return Buffer.byteLength(work.plan.end) + 1
    default: return RESULT_LIMIT
  }
}

/**
 * Application admission and scheduling for the socket owner. Input is charged when bytes arrive, before
 * any frame copy or postMessage. Every written frame first holds an output reservation per socket and
 * globally. Mutations go to the one writer in per-connection order, round-robin across connections.
 */
export class Dispatcher {
  private readonly options: DispatchOptions
  private readonly writer: Lane = { queues: new Map(), idle: [] }
  private readonly readers: Lane = { queues: new Map(), idle: [] }
  private readonly running = new Map<number, { job: Job; worker: Worker; lane: Lane }>()
  private readonly connections = new Set<Connection>()
  private nextJobId = 1
  private nextSocket = 1
  private input = 0
  private jobs = 0
  private output = 0
  private closing = false
  private drained: (() => void) | undefined

  constructor(options: DispatchOptions) {
    this.options = options
    options.bus?.onAny((envelope) => {
      this.publishEvent(envelope)
    })
  }

  attach(writer: Worker, readers: Worker[]): void {
    this.writer.idle.push(writer)
    this.readers.idle.push(...readers)
    this.pump()
  }

  accept(socket: Duplex): void {
    const conn: Connection = {
      id: `${this.options.instanceId}:${this.nextSocket++}`, watch: null, socket, tail: null, partial: [], partialBytes: 0, partialTimer: undefined,
      input: 0, output: 0, writes: 0, stallTimer: undefined, jobs: 0, calls: new Set(), closed: false, reply: false, subscriptions: new Map(),
    }
    this.connections.add(conn)
    socket.on("data", (chunk: Buffer) => {
      // Reading pauses while less than one socket read of headroom remains, so this refusal is a backstop.
      if (conn.input + chunk.length > CONNECTION_INPUT_LIMIT || this.input + chunk.length > GLOBAL_INPUT_LIMIT) {
        if (!conn.reply) { conn.reply = true; this.refuse(conn, OperationCode.Busy, 0) } else socket.destroy()
        return
      }
      this.charge(conn, chunk.length)
      conn.tail = chunk
      this.receive(conn)
    })
    socket.on("error", () => { socket.destroy() })
    socket.once("close", () => { this.disconnect(conn) })
  }

  /** Daemon-assigned IDs of open sockets; live wait claims must name one of them. */
  live(): string[] {
    return [...this.connections].filter((conn) => !conn.closed).map((conn) => conn.id)
  }

  /** Route a worker completion. Throws on an unknown job so the owner stops instead of misdelivering. */
  done(worker: Worker, message: JobDone): void {
    const entry = this.running.get(message.jobId)
    if (entry === undefined || entry.worker !== worker) throw new Error(`unknown worker job ${message.jobId}`)
    this.running.delete(message.jobId)
    entry.lane.idle.push(worker)
    const { job } = entry
    // Any finished mutation is a hint: parked watches wake, and the client's next read decides.
    // A connection's own mutations never wake it, so an empty linked read cannot spin.
    if (entry.lane === this.writer) {
      for (const conn of this.connections) if (conn !== job.call.conn) this.wake(conn, WakeReason.Commit)
      this.emitCommittedEvent(job.work, message.frame)
      this.options.changed?.()
    }
    this.releaseInput(job.call)
    this.write(job.call.conn, message.frame, job.reserved)
    if (job.work.type === "chunk") {
      const { plan, body, offset } = job.work
      const next = offset + CHUNK_LIMIT < plan.bodies[body]!.bytes ? { body, offset: offset + CHUNK_LIMIT } : { body: body + 1, offset: 0 }
      this.stream(job.call, plan, next.body, next.offset)
    } else if (message.stream !== null) this.stream(job.call, message.stream, 0, 0)
    else this.finish(job.call)
    this.settle()
  }

  /**
   * Stop admission, drop reads and keep running admitted mutations under the same output reservations.
   * Resolves when no mutation remains queued or running, so their frames are queued before sockets end.
   * A stalled peer is destroyed by its progress timer, which releases its reservations.
   */
  close(): Promise<void> {
    this.closing = true
    for (const queue of this.readers.queues.values()) for (const job of queue) this.drop(job)
    this.readers.queues.clear()
    for (const conn of this.connections) this.wake(conn, WakeReason.Drain)
    const done = new Promise<void>((resolve) => { this.drained = resolve })
    this.settle()
    return done
  }

  private settle(): void {
    this.pump()
    for (const [conn, tail] of [...this.connections].map((item) => [item, item.tail] as const)) if (tail !== null) this.receive(conn)
    if (this.closing && this.running.size === 0 && this.writer.queues.size === 0) this.drained?.()
  }

  /**
   * Process received bytes while the connection's reply slot is free; otherwise keep the tail and wait.
   * Application output reservations never gate parsing, so status/stop stay answerable behind a busy writer.
   */
  private receive(conn: Connection): void {
    while (conn.tail !== null && !conn.closed) {
      if (conn.reply) { conn.socket.pause(); return }
      conn.reply = true
      const chunk = conn.tail
      const newline = chunk.indexOf(10)
      const piece = newline < 0 ? chunk : chunk.subarray(0, newline + 1)
      conn.tail = newline < 0 || newline + 1 === chunk.length ? null : chunk.subarray(newline + 1)
      if (conn.partialBytes === 0) conn.partialTimer = setTimeout(() => { conn.socket.destroy() }, PROGRESS_TIMEOUT_MS)
      conn.partialBytes += piece.length
      if (conn.partialBytes > REQUEST_LIMIT) {
        clearTimeout(conn.partialTimer)
        const size = conn.partialBytes
        conn.partial = []
        conn.partialBytes = 0
        this.release(conn, conn.tail?.length ?? 0)
        conn.tail = null
        this.refuse(conn, OperationCode.FrameTooLarge, size)
        return
      }
      conn.partial.push(piece)
      if (newline < 0) { conn.reply = false; break }
      clearTimeout(conn.partialTimer)
      const size = conn.partialBytes
      const frame = Buffer.concat(conn.partial, size).subarray(0, size - 1)
      conn.partial = []
      conn.partialBytes = 0
      this.frame(conn, frame, size)
    }
    this.flow()
  }

  /** Handle one complete frame. The caller holds the connection's reply slot. */
  private frame(conn: Connection, bytes: Buffer, size: number): void {
    let value: unknown
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown } catch(error) {
      this.refuse(conn, error instanceof TypeError ? OperationCode.InvalidUtf8 : OperationCode.InvalidRequest, size)
      return
    }
    const callId = own(value, "callId")
    // A duplicate callId, control or application, cannot be answered without hijacking the outstanding call.
    if (isUuid(callId) && conn.calls.has(callId)) { this.refuse(conn, OperationCode.InvalidRequest, size); return }
    if (own(value, "op") === "watch" && own(value, "inputVersion") === undefined) { this.park(conn, callId, value, size); return }
    if (own(value, "op") === "subscribe" && own(value, "inputVersion") === undefined) { this.subscribe(conn, callId, value, size); return }
    if (own(value, "op") === "unsubscribe" && own(value, "inputVersion") === undefined) { this.unsubscribe(conn, callId, value, size); return }
    const type = own(value, "inputVersion") !== undefined ? "execute"
      : own(value, "queryVersion") !== undefined ? "query"
        : own(value, "op") === "result" ? "lookup"
          : own(value, "recordsVersion") !== undefined ? "records" : null
    if (type === null) { this.control(conn, bytes, size); return }
    if (!isUuid(callId)) { this.refuse(conn, OperationCode.InvalidRequest, size); return }
    let code: string | null = own(value, "v") !== 1 ? OperationCode.UnsupportedVersion : this.closing ? TransportCode.Draining : this.options.unavailable()
    let work: Work = { type, value }
    if (code === null && type === "execute") work = { type, value: Object.fromEntries(Object.entries(value as object).filter(([key]) => key !== "callId")) }
    if (code === null && type === "lookup") code = lookupError(value)
    // This frame's bytes are already charged, so the input checks include it.
    if (code === null && (conn.jobs >= CONNECTION_JOB_LIMIT || this.jobs >= GLOBAL_JOB_LIMIT
      || conn.input > CONNECTION_INPUT_LIMIT || this.input > GLOBAL_INPUT_LIMIT)) code = OperationCode.Busy
    if (code !== null) { this.reject(conn, callId, value, code, size); return }
    conn.reply = false
    conn.jobs++
    this.jobs++
    conn.calls.add(callId)
    const recordOp = own(value, "op")
    const recordWrite = type === "records" && typeof recordOp === "string" && recordOp.endsWith(".put")
    this.enqueue(type === "execute" || recordWrite ? this.writer : this.readers, { call: { conn, callId, bytes: size, inputHeld: true }, reserved: 0, work })
    this.pump()
  }

  /**
   * Park until the next finished mutation, the timeout, drain or disconnect. Registering before the client's
   * scan means a commit after that scan always wakes it. The wake is a hint, never a reservation of mail.
   */
  private park(conn: Connection, callId: unknown, value: unknown, size: number): void {
    if (!isUuid(callId)) { this.refuse(conn, OperationCode.InvalidRequest, size); return }
    const timeout = own(value, "timeoutMs")
    let code: string | null = own(value, "v") !== 1 ? OperationCode.UnsupportedVersion : this.closing ? TransportCode.Draining : this.options.unavailable()
    if (code === null && Object.keys(value as object).length !== 4) code = OperationCode.UnknownField
    if (code === null && (!Number.isSafeInteger(timeout) || (timeout as number) < 1 || (timeout as number) > WATCH_LIMIT_MS || conn.watch !== null)) code = OperationCode.InvalidRequest
    if (code === null && (conn.jobs >= CONNECTION_JOB_LIMIT || this.jobs >= GLOBAL_JOB_LIMIT || !this.reserve(conn, WAKE_LIMIT))) code = OperationCode.Busy
    if (code !== null) { this.reject(conn, callId, value, code, size); return }
    this.release(conn, size)
    conn.reply = false
    conn.jobs++
    this.jobs++
    conn.calls.add(callId)
    conn.watch = { callId, timer: setTimeout(() => { this.wake(conn, WakeReason.Timeout); this.settle() }, timeout as number) }
  }

  private wake(conn: Connection, reason: WakeReason): void {
    const watch = conn.watch
    if (watch === null) return
    conn.watch = null
    clearTimeout(watch.timer)
    this.finish({ conn, callId: watch.callId, bytes: 0, inputHeld: false })
    if (conn.closed) { this.unreserve(conn, WAKE_LIMIT); return }
    this.write(conn, JSON.stringify({ v: 1, callId: watch.callId, requestId: null, incarnation: null, outcome: "observed", kind: "wake", reason }), WAKE_LIMIT)
  }

  private subscribe(conn: Connection, callId: unknown, value: unknown, size: number): void {
    if (!isUuid(callId)) { this.refuse(conn, OperationCode.InvalidRequest, size); return }
    if (own(value, "v") !== 1) { this.reject(conn, callId, value, OperationCode.UnsupportedVersion, size); return }
    const rawTypes = own(value, "types")
    let filter: Set<string> | null = null
    if (rawTypes !== undefined) {
      if (!Array.isArray(rawTypes) || rawTypes.some((item) => typeof item !== "string" || item === "")) {
        this.reject(conn, callId, value, OperationCode.InvalidRequest, size)
        return
      }
      filter = new Set(rawTypes as string[])
    }
    this.release(conn, size)
    conn.subscriptions.set(callId, filter)
    this.reply(conn, JSON.stringify({ v: 1, callId, kind: "subscribed", subscriptionId: callId }))
  }

  private unsubscribe(conn: Connection, callId: unknown, value: unknown, size: number): void {
    if (!isUuid(callId)) { this.refuse(conn, OperationCode.InvalidRequest, size); return }
    const subId = own(value, "subscriptionId")
    if (!isUuid(subId)) { this.reject(conn, callId, value, OperationCode.InvalidRequest, size); return }
    this.release(conn, size)
    conn.subscriptions.delete(subId)
    this.reply(conn, JSON.stringify({ v: 1, callId, kind: "unsubscribed", subscriptionId: subId }))
  }

  /** Broadcast one daemon event envelope to every open subscribed connection whose filter matches. */
  publishEvent(envelope: EventEnvelope): void {
    for (const conn of this.connections) {
      if (conn.closed || conn.socket.writableEnded || conn.socket.destroyed || conn.subscriptions.size === 0) continue
      for (const [subscriptionId, filter] of conn.subscriptions) {
        if (filter !== null && !filter.has(envelope.type)) continue
        const frame = JSON.stringify({ v: 1, kind: "event", subscriptionId, envelope })
        const bytes = Buffer.byteLength(frame) + 1
        if (!this.reserve(conn, bytes)) continue
        this.write(conn, frame, bytes)
      }
    }
  }

  private emitCommittedEvent(work: Work, frame: string): void {
    const bus = this.options.bus
    if (bus === undefined || work.type !== "execute") return
    try {
      const parsed = JSON.parse(frame) as Record<string, unknown>
      if (parsed["outcome"] !== "committed" || parsed["kind"] !== "result") return
      const result = parsed["result"] as Record<string, unknown> | undefined
      if (result === undefined) return
      const op = result["op"]
      const data = result["data"] as Record<string, unknown> | undefined
      if (data === undefined) return
      const requestInput = own(work.value, "input")

      switch (op) {
        case "send":
        case "reply":
        case "broadcast":
          bus.emit(DaemonEvent.MailSent, {
            requestId: typeof parsed["requestId"] === "string" ? parsed["requestId"] : "",
            op,
            message: data["message"] as MessageViewV1,
            receipts: data["receipts"] as ReceiptViewV1[],
          })
          break
        case "read": {
          const items = Array.isArray(data["items"]) ? data["items"] as { message: MessageViewV1 }[] : []
          if (items.length > 0) {
            bus.emit(DaemonEvent.MailRead, {
              actor: data["actor"] as IdentityViewV1,
              messageIds: items.map((item) => item.message.messageId),
            })
          }
          break
        }
        case "ack": {
          const receipt = data["receipt"] as ReceiptViewV1 | undefined
          if (receipt !== undefined) {
            const rawNote = own(requestInput, "note")
            const actor = own(requestInput, "actor") as IdentityViewV1 | undefined
            bus.emit(DaemonEvent.MailAcked, {
              actor: actor ?? { sessionId: "", session: "", teammateId: receipt.recipientId, teammate: "" },
              messageIds: [receipt.messageId],
              note: typeof rawNote === "string" ? rawNote : null,
            })
          }
          break
        }
        case "ack-all": {
          const receipts = Array.isArray(data["receipts"]) ? data["receipts"] as ReceiptViewV1[] : []
          if (receipts.length > 0) {
            const rawNote = own(requestInput, "note")
            bus.emit(DaemonEvent.MailAcked, {
              actor: data["actor"] as IdentityViewV1,
              messageIds: receipts.map((receipt) => receipt.messageId),
              note: typeof rawNote === "string" ? rawNote : null,
            })
          }
          break
        }
        case "cancel": {
          const items = Array.isArray(data["items"])
            ? data["items"] as { messageId: string; changed: boolean }[]
            : []
          const cancelledIds = items.filter((item) => item.changed).map((item) => item.messageId)
          if (cancelledIds.length > 0) {
            bus.emit(DaemonEvent.MailCancelled, {
              actor: data["actor"] as IdentityViewV1,
              messageIds: cancelledIds,
            })
          }
          break
        }
        case "thread-update": {
          const thread = data["thread"] as ThreadSummaryV1
          const action = own(requestInput, "action") as ThreadAction | undefined
          const actor = own(requestInput, "actor") as IdentityViewV1 | undefined
          if (action !== undefined && actor !== undefined) {
            bus.emit(DaemonEvent.ThreadUpdated, {
              actor,
              threadId: thread.threadId,
              action,
              thread,
            })
          }
          break
        }
        case "session-create": {
          const session = data["session"] as SessionViewV1
          const actor = own(requestInput, "actor") as IdentityViewV1 | undefined
          bus.emit(DaemonEvent.SessionCreated, {
            session,
            ...(actor === undefined ? {} : { actor }),
          })
          break
        }
        case "session-rename":
          bus.emit(DaemonEvent.SessionRenamed, {
            session: data["session"] as SessionViewV1,
            previousName: typeof data["previous"] === "string" ? data["previous"] : "",
          })
          break
        case "register":
          bus.emit(DaemonEvent.TeammateJoined, {
            actor: data["actor"] as IdentityViewV1,
            bindingId: "",
            kind: "shell",
          })
          break
        case "join": {
          const rawKind = own(requestInput, "harness")
          const rawReplace = own(requestInput, "replace")
          bus.emit(DaemonEvent.TeammateJoined, {
            actor: data["actor"] as IdentityViewV1,
            bindingId: typeof data["bindingId"] === "string" ? data["bindingId"] : "",
            kind: typeof rawKind === "string" ? rawKind : "shell",
            ...(typeof rawReplace === "boolean" ? { replaced: rawReplace } : {}),
          })
          break
        }
        case "rename":
          bus.emit(DaemonEvent.TeammateRenamed, {
            actor: data["actor"] as IdentityViewV1,
            previousName: typeof data["previousName"] === "string" ? data["previousName"] : "",
          })
          break
        case "leave": {
          const rawHandoff = own(requestInput, "handoff")
          bus.emit(DaemonEvent.TeammateLeft, {
            actor: data["actor"] as IdentityViewV1,
            handoffPresent: typeof rawHandoff === "string" && rawHandoff.length > 0,
          })
          break
        }
      }
    } catch {
      // Never disrupt dispatch if event inspection fails.
    }
  }

  /** Existing versioned control stays answerable on the same persistent socket. */
  private control(conn: Connection, bytes: Buffer, size: number): void {
    this.release(conn, size)
    let response: ControlResponse
    let end = false
    try { response = this.options.control(controlProtocol.parseControlRequest(bytes)) } catch(error) {
      const refusal = error instanceof ControlError ? error : new ControlError(ControlCode.Internal)
      end = refusal.callId === null
      response = { v: 1, callId: refusal.callId, kind: "error", code: refusal.code, instanceId: this.options.instanceId }
    }
    const frame = controlProtocol.encodeControlResponse(response)
    this.reply(conn, frame.subarray(0, frame.length - 1).toString())
    if (end) this.end(conn)
  }

  /** Uncorrelatable input: one error frame with null correlation, then close the connection. */
  private refuse(conn: Connection, code: string, size: number): void {
    this.reject(conn, null, {}, code, size)
    this.end(conn)
  }

  private reject(conn: Connection, callId: string | null, value: unknown, code: string, size: number): void {
    this.release(conn, size)
    const requestId = readable(own(value, "requestId") ?? own(own(value, "input"), "requestId"))
    this.reply(conn, JSON.stringify({ v: 1, callId, requestId, incarnation: readable(own(value, "incarnation")), outcome: "rejected", kind: "error", code }))
  }

  private end(conn: Connection): void {
    conn.closed = true
    this.release(conn, conn.tail?.length ?? 0)
    conn.tail = null
    conn.socket.end()
  }

  private enqueue(lane: Lane, job: Job, front = false): void {
    const queue = lane.queues.get(job.call.conn)
    if (queue === undefined) lane.queues.set(job.call.conn, [job])
    else if (front) queue.unshift(job)
    else queue.push(job)
  }

  private pump(): void {
    for (const lane of [this.writer, this.readers]) {
      if (this.closing && lane === this.readers) continue
      for (;;) {
        const job = this.next(lane)
        if (job === undefined) break
        if (job.work.type === "end") {
          this.write(job.call.conn, job.work.plan.end, job.reserved)
          this.finish(job.call)
        } else this.post(job, lane.idle.pop()!, lane)
      }
    }
  }

  /** Round-robin: take the first connection whose head job can reserve its output, then move it to the back. */
  private next(lane: Lane): Job | undefined {
    for (const [conn, queue] of lane.queues) {
      const job = queue[0]!
      if (job.work.type !== "end" && lane.idle.length === 0) continue
      if (!conn.closed) {
        const bytes = need(job.work)
        if (!this.reserve(conn, bytes)) continue
        job.reserved = bytes
      }
      queue.shift()
      lane.queues.delete(conn)
      if (queue.length > 0) lane.queues.set(conn, queue)
      return job
    }
    return undefined
  }

  /** Application output only; each socket's reply slot is held back from both totals (see REPLY_HEADROOM). */
  private reserve(conn: Connection, bytes: number): boolean {
    if (conn.output + bytes > SOCKET_OUTPUT_LIMIT - CONTROL_LIMIT || this.output + bytes > GLOBAL_OUTPUT_LIMIT - REPLY_HEADROOM) return false
    conn.output += bytes
    this.output += bytes
    return true
  }

  private post(job: Job, worker: Worker, lane: Lane): void {
    const jobId = this.nextJobId++
    this.running.set(jobId, { job, worker, lane })
    let message: WorkerJob
    if (job.work.type === "chunk") {
      const { plan, body, offset } = job.work
      message = { kind: "job", jobId, type: "chunk", header: plan.header, body: plan.bodies[body]!, offset }
    } else if (job.work.type === "end") throw new Error("stream end has no worker job")
    else if (job.work.type === "execute" || job.work.type === "query") {
      message = { kind: "job", jobId, type: job.work.type, callId: job.call.callId, value: job.work.value, stamp: { socket: job.call.conn.id, live: this.live() } }
    } else message = { kind: "job", jobId, type: job.work.type, callId: job.call.callId, value: job.work.value }
    worker.postMessage(message)
  }

  /** One chunk at a time, ahead of that connection's other reads. Other calls' frames may interleave by callId. */
  private stream(call: Call, plan: StreamPlan, from: number, offset: number): void {
    if (call.conn.closed || this.closing) { this.finish(call); return }
    let body = from
    while (plan.bodies[body]?.bytes === 0) body++ // An empty body has no chunks.
    const work: Work = body < plan.bodies.length ? { type: "chunk", plan, body, offset } : { type: "end", plan }
    this.enqueue(this.readers, { call, reserved: 0, work }, true)
  }

  private drop(job: Job): void {
    this.releaseInput(job.call)
    this.unreserve(job.call.conn, job.reserved)
    this.finish(job.call)
  }

  private finish(call: Call): void {
    call.conn.jobs--
    this.jobs--
    call.conn.calls.delete(call.callId)
  }

  private releaseInput(call: Call): void {
    if (!call.inputHeld) return
    call.inputHeld = false
    this.release(call.conn, call.bytes)
  }

  private charge(conn: Connection, bytes: number): void {
    conn.input += bytes
    this.input += bytes
    this.flow()
  }

  private release(conn: Connection, bytes: number): void {
    conn.input -= bytes
    this.input -= bytes
    this.flow()
  }

  private unreserve(conn: Connection, bytes: number): void {
    conn.output -= bytes
    this.output -= bytes
  }

  /** Write one LF-terminated application frame inside its reservation; actual bytes stay charged until flushed. */
  private write(conn: Connection, frame: string, reserved: number): void {
    this.unreserve(conn, reserved)
    if (conn.socket.writableEnded || conn.socket.destroyed) return
    const bytes = Buffer.byteLength(frame) + 1
    if (bytes > reserved) { conn.socket.destroy(new Error(`daemon frame of ${bytes} bytes exceeds its ${reserved}-byte reservation`)); return }
    conn.output += bytes
    this.output += bytes
    this.send(conn, frame, () => { this.unreserve(conn, bytes) })
  }

  /** Write a control or rejection reply in the connection's own reserved slot, freed when flushed. */
  private reply(conn: Connection, frame: string): void {
    if (conn.socket.writableEnded || conn.socket.destroyed) { conn.reply = false; return }
    const bytes = Buffer.byteLength(frame) + 1
    if (bytes > CONTROL_LIMIT) { conn.socket.destroy(new Error(`daemon reply of ${bytes} bytes exceeds ${CONTROL_LIMIT}`)); return }
    this.send(conn, frame, () => { conn.reply = false })
  }

  private send(conn: Connection, frame: string, flushed: () => void): void {
    if (conn.writes++ === 0) this.arm(conn)
    conn.socket.write(`${frame}\n`, () => {
      conn.writes--
      clearTimeout(conn.stallTimer)
      if (conn.writes > 0) this.arm(conn)
      flushed()
      this.flow()
      this.settle()
    })
  }

  // ponytail: progress is observed per flushed frame, so one 8 MiB frame must flush within 5 s.
  private arm(conn: Connection): void {
    conn.stallTimer = setTimeout(() => { conn.socket.destroy() }, PROGRESS_TIMEOUT_MS)
  }

  /** Pause reading unless one more socket read fits every input budget and buffered output is under its cap. */
  private flow(): void {
    const global = this.input + READ_LIMIT > GLOBAL_INPUT_LIMIT
    for (const conn of this.connections) {
      if (conn.socket.destroyed) continue
      if (global || conn.tail !== null || conn.input + READ_LIMIT > CONNECTION_INPUT_LIMIT || conn.output > SOCKET_OUTPUT_LIMIT) conn.socket.pause()
      else if (conn.socket.isPaused()) conn.socket.resume()
    }
  }

  private disconnect(conn: Connection): void {
    conn.closed = true
    this.connections.delete(conn)
    clearTimeout(conn.partialTimer)
    clearTimeout(conn.stallTimer)
    this.release(conn, conn.partialBytes + (conn.tail?.length ?? 0))
    conn.partialBytes = 0
    conn.partial = []
    conn.tail = null
    // A parked watch ends with its socket. Claims need no release job: a closed socket is never live again.
    this.wake(conn, WakeReason.Drain)
    // Queries, chunks and stream ends have no effects and are dropped. Queued mutations stay admitted and run.
    for (const job of this.readers.queues.get(conn) ?? []) this.drop(job)
    this.readers.queues.delete(conn)
    this.options.changed?.()
    this.settle()
  }
}

function lookupError(value: unknown): string | null {
  const keys = Object.keys(value as object)
  const input = own(value, "input")
  if (keys.length !== 5 || !["v", "callId", "incarnation", "op", "input"].every((key) => keys.includes(key))) return OperationCode.UnknownField
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).length !== 1) return OperationCode.UnknownField
  return readable(own(input, "requestId")) === null || readable(own(value, "incarnation")) === null ? OperationCode.InvalidRequest : null
}

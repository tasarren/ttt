import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { lstat, opendir, stat } from "node:fs/promises"
import { uptime } from "node:os"
import { dirname, join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { Board, LayoutRepository, ResultCodec } from "@ttt/board"
import type { MailboxScheduler, WaitContext } from "@ttt/board"
import { OperationCode, OperationError, SavedRecordError, canonicalJson, errorMessage, isErrno } from "@ttt/core"
import type { BodyReferenceV1, DeliveryJob, ResolvedRefsV1 } from "@ttt/core"
import { EngineStore, SCHEMA_DIGEST, SCHEMA_VERSION, StoreError } from "@ttt/engine"
import type { BoardDatabase } from "@ttt/engine"
import { ControlCode, UnavailableCode, WorkerRole, controlProtocol, isUuid } from "./protocol.ts"
import type { DeliveryCommand, JobDone, StreamHeader, StreamPlan, WorkerJob, WorkerMessage } from "./protocol.ts"

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch(error) {
    if (isErrno(error, "ENOENT")) return false
    throw error
  }
}

/** A source-preserving legacy directory must not become an apparently empty new store. */
async function barrier(path: string): Promise<UnavailableCode | null> {
  const home = dirname(path)
  if (await present(join(home, "recovery", "restore.json"))) return UnavailableCode.Restore
  let legacy: boolean
  try {
    const directory = await opendir(join(home, "boards"))
    try { legacy = await directory.read() !== null } finally { await directory.close() }
  } catch(error) {
    if (isErrno(error, "ENOENT")) return null
    throw error
  }
  if (!legacy) return null
  try {
    if ((await stat(path)).size === 0) return UnavailableCode.Migration
  } catch(error) {
    if (isErrno(error, "ENOENT")) return UnavailableCode.Migration
    throw error
  }
  // A non-empty DB alongside retained sources is a completed import; the store open that follows
  // refuses it unless it is compatible (the writer upgrades an older packaged schema first).
  return null
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined
}
function id(value: unknown): string | null { return isUuid(value) ? value : null }
const quote = (value: string | null): string => JSON.stringify(value)
const codec = new ResultCodec()
type Framed = Omit<JobDone, "kind" | "jobId">

/** Pre-commit refusals keep every readable correlation ID; everything else is a worker failure. */
function rejection(callId: string, value: unknown, error: OperationError): string {
  const input = field(value, "input")
  const requestId = id(field(value, "requestId") ?? field(input, "requestId"))
  // Only an unverified same-boot generation carries its stale server evidence, so the client can
  // check /proc for that exact process and retry with an absence proof. Every other frame is unchanged.
  const detail = error.code === OperationCode.IdentityUncertain && error.detail !== undefined
    ? `,"detail":${canonicalJson(error.detail)}`
    : ""
  return `{"v":1,"callId":${quote(callId)},"requestId":${quote(requestId)},"incarnation":${quote(id(field(value, "incarnation")))},"outcome":"rejected","kind":"error","code":${quote(error.code)}${detail}}`
}

/** A body-refs result becomes start metadata plus bounded chunk jobs; the stored result text is embedded unchanged. */
function framed(header: Omit<StreamHeader, "streamId">, outcome: string, result: unknown, resultText: string, nextRequestId: string | null, resolved: ResolvedRefsV1 | null): Framed {
  const prefix = `{"v":1,"callId":${quote(header.callId)},"requestId":${quote(header.requestId)},"incarnation":${quote(header.incarnation)},"outcome":${quote(outcome)}${resolved === null ? "" : `,"resolved":${canonicalJson(resolved)}`}`
  const references = codec.bodyReferences(result)
  if (references.length === 0) return { frame: `${prefix},"kind":"result","result":${resultText},"nextRequestId":${quote(nextRequestId)}}`, stream: null }
  const streamId = randomUUID()
  const metadataSha256 = createHash("sha256").update(resultText).digest("hex")
  const bodies = references.map(({ messageId, bytes, sha256 }) => ({ messageId, bytes, sha256 }))
  const stream: StreamPlan = {
    header: { ...header, streamId }, bodies,
    end: JSON.stringify({ v: 1, callId: header.callId, requestId: header.requestId, incarnation: header.incarnation, kind: "result-end", streamId, metadataSha256, bodies }),
  }
  return { frame: `${prefix},"kind":"result-start","streamId":${quote(streamId)},"result":${resultText},"metadataSha256":${quote(metadataSha256)}}`, stream }
}

function chunk(ops: MailboxScheduler, header: StreamHeader, body: BodyReferenceV1, offset: number): string {
  const data = Buffer.from(ops.bodyChunk(body, offset)).toString("base64")
  return JSON.stringify({ v: 1, callId: header.callId, requestId: header.requestId, incarnation: header.incarnation, kind: "result-chunk",
    streamId: header.streamId, messageId: body.messageId, offset, data })
}

/** Execute one admitted job against the held store. A domain refusal throws `OperationError` to the caller. */
/** Read once per worker: wait deadlines compare uptime within this boot and wall time after a reboot. */
const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
function context(stamp: { socket: string; live: string[] }): WaitContext {
  return { clock: { bootId: BOOT_ID, uptimeMs: Math.floor(uptime() * 1000), wallMs: Date.now() }, ...stamp }
}

function perform(board: Board, job: WorkerJob): Framed {
  const ops = board.mailbox
  switch (job.type) {
    case "chunk": return { frame: chunk(ops, job.header, { kind: "reference", ...job.body }, job.offset), stream: null }
    case "execute": {
      const reply = ops.execute(job.value, undefined, context(job.stamp))
      const request = job.value as { requestId: string; incarnation: string }
      return framed({ callId: job.callId, requestId: request.requestId, incarnation: request.incarnation }, reply.outcome, reply.result, reply.resultText, reply.nextRequestId, reply.resolved)
    }
    case "query": {
      const result = ops.query(job.value, undefined, context(job.stamp)) // validates the whole query, including its incarnation
      const { incarnation } = job.value as { incarnation: string }
      return framed({ callId: job.callId, requestId: null, incarnation }, "observed", result, canonicalJson(result), null, null)
    }
    case "lookup": {
      // The dispatcher validated this closed lookup shape before admission.
      const { incarnation, input: { requestId } } = job.value as { incarnation: string; input: { requestId: string } }
      const found = ops.lookup(requestId, incarnation)
      if (found === null) return { frame: JSON.stringify({ v: 1, callId: job.callId, requestId, incarnation, outcome: "observed", kind: "missing" }), stream: null }
      return framed({ callId: job.callId, requestId, incarnation }, "observed", found.result, found.resultText, found.nextRequestId, found.resolved)
    }
    case "records": {
      const request = LayoutRepository.parseRequest(job.value)
      const result = board.records.execute(request)
      return { frame: JSON.stringify({ v: 1, callId: job.callId, kind: "records", op: request.op, result }), stream: null }
    }
  }
}

async function run(): Promise<void> {
  const port = parentPort
  if (port === null) throw new Error("daemon worker requires a parent port")
  let db: BoardDatabase | undefined
  let closed = false
  const send = (message: WorkerMessage): void => { port.postMessage(message) }
  const close = (): void => {
    if (closed) return
    closed = true
    db?.close()
    port.close()
  }
  const fatal = (error: unknown): void => {
    const code = error instanceof StoreError ? error.code : ControlCode.Internal
    send({ kind: "fatal", code, message: errorMessage(error) })
    if (!(error instanceof StoreError)) process.exitCode = 1
    close()
  }
  try {
    const options = controlProtocol.parseWorkerInput(workerData as unknown)
    const blocked = await barrier(options.path)
    if (blocked !== null) {
      send({ kind: "fatal", code: blocked, message: blocked })
      close()
      return
    }
    const engineStore = new EngineStore(options.path)
    const store = options.role === WorkerRole.Writer ? engineStore.openWriter() : engineStore.openReader()
    db = store
    const meta = store.read((tx) => tx.get<{ incarnation: unknown; schema_version: unknown; schema_digest: unknown }>(
      "select incarnation,schema_version,schema_digest from store_meta where id=1"))
    if (meta === undefined || !isUuid(meta.incarnation) || meta.schema_version !== SCHEMA_VERSION || meta.schema_digest !== SCHEMA_DIGEST) throw new Error("worker metadata did not match verified schema")
    const board = new Board(store, { configRevision: options.configRevision })
    port.on("message", (value: unknown) => {
      if (closed) return
      try {
        const kind = field(value, "kind")
        if (kind === "job") {
          const job = value as WorkerJob
          if (job.type === "execute" && options.role !== WorkerRole.Writer) throw new Error("mutation sent to a reader")
          if (job.type === "records" && String((job.value as { op?: unknown }).op).endsWith(".put") && options.role !== WorkerRole.Writer) {
            throw new Error("mutation sent to a reader")
          }
          let done: Framed
          try { done = perform(board, job) } catch(error) {
            if (job.type === "chunk") throw error
            if (error instanceof SavedRecordError) {
              done = { frame: JSON.stringify({ v: 1, callId: job.callId, requestId: null, incarnation: null, outcome: "rejected", kind: "error", code: error.code }), stream: null }
            } else if (!(error instanceof OperationError)) throw error
            else done = { frame: rejection(job.callId, job.value, error), stream: null }
          }
          send({ kind: "done", jobId: job.jobId, ...done })
          return
        }
        if (kind === "delivery") {
          if (options.role !== WorkerRole.Writer) throw new Error("delivery sent to a reader")
          const command = value as DeliveryCommand
          try {
            send({ kind: "delivered", id: command.id, result: board.mailbox.delivery(command.value as DeliveryJob, context(command.stamp)), error: null })
          } catch(error) {
            if (!(error instanceof OperationError)) throw error
            send({ kind: "delivered", id: command.id, result: null, error: error.message })
          }
          return
        }
        if (kind !== "close" || Object.keys(value as object).length !== 1) throw new Error("invalid worker command")
        store.close()
        send({ kind: "closed" })
        close()
      } catch(error) { fatal(error) }
    })
    port.on("close", close)
    send({ kind: "ready", role: options.role, incarnation: meta.incarnation, schemaVersion: SCHEMA_VERSION, schemaDigest: SCHEMA_DIGEST })
  } catch(error) { fatal(error) }
}

await run()

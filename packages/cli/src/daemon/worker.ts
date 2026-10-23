import { lstat, opendir, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { SCHEMA_DIGEST, SCHEMA_VERSION, StoreError, isErrno, openReader, openWriter } from "@ttt/board"
import type { BoardDatabase } from "@ttt/board"
import { ControlCode, UnavailableCode, WorkerRole, isUuid, parseWorkerInput } from "../protocol.ts"
import type { WorkerMessage } from "../protocol.ts"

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
  // A compatible initialized DB alongside retained sources is a legitimate completed import.
  const reader = openReader(path)
  reader.close()
  return null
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
  try {
    const options = parseWorkerInput(workerData as unknown)
    const blocked = await barrier(options.path)
    if (blocked !== null) {
      send({ kind: "fatal", code: blocked, message: blocked })
      close()
      return
    }
    db = options.role === WorkerRole.Writer ? openWriter(options.path) : openReader(options.path)
    const meta = db.read((tx) => tx.get<{ incarnation: unknown; schema_version: unknown; schema_digest: unknown }>(
      "select incarnation,schema_version,schema_digest from store_meta where id=1"))
    if (meta === undefined || !isUuid(meta.incarnation) || meta.schema_version !== SCHEMA_VERSION || meta.schema_digest !== SCHEMA_DIGEST) throw new Error("worker metadata did not match verified schema")
    port.on("message", (value: unknown) => {
      try {
        if (typeof value !== "object" || value === null || Object.keys(value).length !== 1 || !("kind" in value) || value.kind !== "close") throw new Error("invalid worker lifecycle command")
        db?.close()
        send({ kind: "closed" })
        close()
      } catch(error) {
        send({ kind: "fatal", code: ControlCode.Internal, message: error instanceof Error ? error.message : String(error) })
        process.exitCode = 1
        close()
      }
    })
    port.on("close", close)
    send({ kind: "ready", role: options.role, incarnation: meta.incarnation, schemaVersion: SCHEMA_VERSION, schemaDigest: SCHEMA_DIGEST })
  } catch(error) {
    const code = error instanceof StoreError ? error.code : ControlCode.Internal
    send({ kind: "fatal", code, message: error instanceof Error ? error.message : String(error) })
    if (!(error instanceof StoreError)) process.exitCode = 1
    close()
  }
}

await run()

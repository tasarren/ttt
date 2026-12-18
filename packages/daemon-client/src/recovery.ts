import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

import { CliError, REQUEST_LIMIT, UUID_RE, canonicalJson, errorMessage, isErrno } from "@ttt/core"
import type { ActorRef, RegistrationV1, RequestV1 } from "@ttt/core"

export type SavedRequest = {
  readonly request: RequestV1
  readonly registration: RegistrationV1 | null
  readonly text: string
  readonly dev: number
  readonly ino: number
}

/** Compact identity of one published envelope, kept instead of its full text for deferred cleanup. */
export type RecordRef = {
  readonly requestId: string
  readonly incarnation: string
  readonly dev: number
  readonly ino: number
  readonly sha256: string
}

export function recordRef(saved: SavedRequest): RecordRef {
  return {
    requestId: saved.request.requestId,
    incarnation: saved.request.incarnation,
    dev: saved.dev,
    ino: saved.ino,
    sha256: digest(saved.text),
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

type EntryKey = { v: 1; incarnationEntry: string; fileEntry: string }

export type RecoveryItem = {
  path: string
  condition: "pending" | "staging" | "invalid" | "changed"
  requestId: string | null
  incarnation: string | null
  op: RequestV1["op"] | null
  actor: ActorRef | null
  targets: ActorRef[]
  targetsRemaining: number | null
  reason: string | null
}

export type RecoveryPage = { v: 1; items: RecoveryItem[]; next: string | null }

const LIST_LIMIT = 1024 * 1024
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const STAGING = new RegExp(`^\\.${UUID_PATTERN}\\.tmp\\.${UUID_PATTERN}$`)

function invalid(message: string): never {
  throw new CliError(`invalid recovery record: ${message}`, 2)
}

function assertUuid(value: string): string {
  if (!UUID_RE.test(value)) invalid("expected a canonical UUID")
  return value
}

function isSafeEntry(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && !/[/\0]/.test(value) && value !== "." && value !== ".."
}

function parseCursor(value: string): EntryKey {
  try {
    if (value.length > 4096) invalid("invalid list cursor")
    const bytes = Buffer.from(value, "base64url")
    if (bytes.toString("base64url") !== value) invalid("invalid list cursor")
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (typeof raw !== "object" || raw === null) invalid("invalid list cursor")
    const row = raw as Record<string, unknown>
    if (
      Object.keys(row).length !== 3
      || row["v"] !== 1
      || !isSafeEntry(row["incarnationEntry"])
      || row["incarnationEntry"] === ""
      || !isSafeEntry(row["fileEntry"])
    ) {
      invalid("invalid list cursor")
    }
    const key: EntryKey = { v: 1, incarnationEntry: row["incarnationEntry"], fileEntry: row["fileEntry"] }
    if (canonicalJson(key) !== bytes.toString("utf8")) invalid("noncanonical list cursor")
    return key
  } catch(error) {
    if (error instanceof CliError) throw error
    return invalid("invalid list cursor")
  }
}

function encodeCursor(key: EntryKey): string {
  return Buffer.from(canonicalJson(key)).toString("base64url")
}

function compareKeys(a: EntryKey, b: EntryKey): number {
  const x = a.incarnationEntry === b.incarnationEntry ? a.fileEntry : a.incarnationEntry
  const y = a.incarnationEntry === b.incarnationEntry ? b.fileEntry : b.incarnationEntry
  return x < y ? -1 : x > y ? 1 : 0
}

function clip(text: string): string {
  if (Buffer.byteLength(text) <= 1024) return text
  let clipped = ""
  for (const scalar of text) {
    if (Buffer.byteLength(clipped) + Buffer.byteLength(scalar) > 1000) break
    clipped += scalar
  }
  return `${clipped} [clipped]`
}

async function isPrivateDirectory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
      invalid(`expected private real directory: ${path}`)
    }
    return true
  } catch(error) {
    if (isErrno(error, "ENOENT")) return false
    throw error
  }
}

async function flushDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function flushAncestors(path: string): Promise<void> {
  let current = resolve(path)
  for (;;) {
    await flushDirectory(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  await isPrivateDirectory(path)
  await flushAncestors(path)
}

function parseEnvelope(raw: string): { request: RequestV1; registration: RegistrationV1 | null } {
  if (Buffer.byteLength(raw) + 1 > REQUEST_LIMIT) invalid("envelope exceeds REQUEST_LIMIT")
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) invalid("envelope must be an object")
  if (canonicalJson(parsed) !== raw) invalid("noncanonical envelope")
  const obj = parsed as Record<string, unknown>
  if (obj["v"] !== 1 || typeof obj["op"] !== "string" || typeof obj["requestId"] !== "string" || typeof obj["incarnation"] !== "string") {
    invalid("envelope missing required v1 fields")
  }
  assertUuid(obj["requestId"])
  assertUuid(obj["incarnation"])
  const registration = (obj["registration"] as RegistrationV1 | undefined) ?? null
  const base = { ...obj }
  delete base["registration"]
  return { request: base as unknown as RequestV1, registration }
}

/**
 * Durable client-side request envelope store (`<home>/recovery/pending/<incarnation>/<requestId>.json`).
 * Zero dependency on `@ttt/board` or `@ttt/daemon`.
 */
export class RecoveryStore {
  readonly home: string
  readonly root: string

  constructor(home: string) {
    this.home = resolve(home)
    this.root = join(this.home, "recovery")
  }

  static async open(home: string): Promise<RecoveryStore> {
    const resolved = await realpath(home).catch((error: unknown) => {
      if (isErrno(error, "ENOENT")) return resolve(home)
      throw error
    })
    return new RecoveryStore(resolved)
  }

  async publish(request: RequestV1, registration: RegistrationV1 | null = null): Promise<SavedRequest> {
    const incarnation = assertUuid(request.incarnation)
    const requestId = assertUuid(request.requestId)
    const envelope = registration === null ? request : { ...request, registration }
    const text = canonicalJson(envelope)
    if (Buffer.byteLength(text) + 1 > REQUEST_LIMIT) {
      throw new CliError("request envelope exceeds frame limit", 2)
    }

    const dir = join(this.root, incarnation)
    await ensurePrivateDir(dir)
    const finalPath = join(dir, `${requestId}.json`)
    const tempPath = join(dir, `.${requestId}.tmp.${randomUUID()}`)

    const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      await handle.writeFile(text, "utf8")
      await handle.sync()
      const info = await handle.stat()
      await link(tempPath, finalPath)
      await flushDirectory(dir)
      await unlink(tempPath).catch(() => {})
      await flushDirectory(dir)
      return { request, registration, text, dev: info.dev, ino: info.ino }
    } finally {
      await handle.close()
    }
  }

  async read(incarnation: string, requestId: string): Promise<SavedRequest> {
    const dir = join(this.root, assertUuid(incarnation))
    const filePath = join(dir, `${assertUuid(requestId)}.json`)
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await handle.stat()
      if (!info.isFile()) invalid("expected a regular file")
      if (info.size > REQUEST_LIMIT) invalid("recovery file exceeds REQUEST_LIMIT")
      const bytes = await handle.readFile()
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      const { request, registration } = parseEnvelope(text)
      if (request.incarnation !== incarnation || request.requestId !== requestId) {
        invalid("envelope IDs do not match path")
      }
      return { request, registration, text, dev: info.dev, ino: info.ino }
    } finally {
      await handle.close()
    }
  }

  async remove(ref: RecordRef): Promise<boolean> {
    const dir = join(this.root, assertUuid(ref.incarnation))
    const filePath = join(dir, `${assertUuid(ref.requestId)}.json`)
    try {
      const info = await lstat(filePath)
      if (!info.isFile() || info.dev !== ref.dev || info.ino !== ref.ino) return false
      await unlink(filePath)
      await flushDirectory(dir)
      return true
    } catch(error) {
      if (isErrno(error, "ENOENT")) return false
      throw error
    }
  }

  async list(limit = 100, after?: string): Promise<RecoveryPage> {
    const bound = Math.min(Math.max(1, limit), 1000)
    const cursor = after === undefined ? null : parseCursor(after)
    if (!(await isPrivateDirectory(this.root))) return { v: 1, items: [], next: null }

    const entries: { key: EntryKey; fullPath: string }[] = []
    for await (const inc of await opendir(this.root)) {
      if (!inc.isDirectory()) continue
      const incPath = join(this.root, inc.name)
      for await (const file of await opendir(incPath)) {
        entries.push({
          key: { v: 1, incarnationEntry: inc.name, fileEntry: file.name },
          fullPath: join(incPath, file.name),
        })
      }
    }

    entries.sort((a, b) => compareKeys(a.key, b.key))
    const items: RecoveryItem[] = []
    let totalBytes = 0
    let next: string | null = null

    for (const entry of entries) {
      if (cursor !== null && compareKeys(entry.key, cursor) <= 0) continue
      const item = await this.inspectEntry(entry.key, entry.fullPath)
      const size = Buffer.byteLength(JSON.stringify(item))
      if (items.length >= bound || (items.length > 0 && totalBytes + size > LIST_LIMIT)) {
        next = encodeCursor(items.length > 0 ? entries[entries.indexOf(entry) - 1]!.key : entry.key)
        break
      }
      items.push(item)
      totalBytes += size
    }

    return { v: 1, items, next }
  }

  private async inspectEntry(key: EntryKey, fullPath: string): Promise<RecoveryItem> {
    const name = basename(fullPath)
    if (STAGING.test(name)) {
      return { path: fullPath, condition: "staging", requestId: null, incarnation: key.incarnationEntry, op: null, actor: null, targets: [], targetsRemaining: null, reason: "incomplete staging file" }
    }
    try {
      const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > REQUEST_LIMIT) {
          return { path: fullPath, condition: "invalid", requestId: null, incarnation: key.incarnationEntry, op: null, actor: null, targets: [], targetsRemaining: null, reason: "oversized or non-regular file" }
        }
        const text = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile())
        const { request } = parseEnvelope(text)
        const rawTargets = "targets" in request.input ? request.input.targets : []
        const shownTargets = rawTargets.slice(0, 10)
        return {
          path: fullPath,
          condition: "pending",
          requestId: request.requestId,
          incarnation: request.incarnation,
          op: request.op,
          actor: request.input.actor,
          targets: shownTargets,
          targetsRemaining: rawTargets.length > shownTargets.length ? rawTargets.length - shownTargets.length : null,
          reason: null,
        }
      } finally {
        await handle.close()
      }
    } catch(error) {
      return {
        path: fullPath,
        condition: "invalid",
        requestId: null,
        incarnation: key.incarnationEntry,
        op: null,
        actor: null,
        targets: [],
        targetsRemaining: null,
        reason: clip(errorMessage(error)),
      }
    }
  }
}

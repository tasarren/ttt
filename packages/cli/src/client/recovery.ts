import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { REQUEST_LIMIT, canonicalJson, isErrno, parseClaimedRequest } from "@ttt/board"
import type { ActorRef, RegistrationV1, RequestV1 } from "@ttt/board"
import { CliError } from "../cli-error.ts"
import { canonicalHome } from "../daemon/ownership.ts"
import { isUuid } from "../protocol.ts"

export type SavedRequest = { readonly request: RequestV1; readonly registration: RegistrationV1 | null; readonly text: string; readonly dev: number; readonly ino: number }
/** Compact identity of one published envelope, kept instead of its full text for deferred cleanup. */
export type RecordRef = { readonly requestId: string; readonly incarnation: string; readonly dev: number; readonly ino: number; readonly sha256: string }
export function recordRef(saved: SavedRequest): RecordRef {
  return { requestId: saved.request.requestId, incarnation: saved.request.incarnation, dev: saved.dev, ino: saved.ino, sha256: digest(saved.text) }
}
function digest(text: string): string { return createHash("sha256").update(text).digest("hex") }
type EntryKey = { v: 1; incarnationEntry: string; fileEntry: string }
export type RecoveryItem = {
  path: string; condition: "pending" | "staging" | "invalid" | "changed"; requestId: string | null; incarnation: string | null
  op: RequestV1["op"] | null; actor: ActorRef | null; targets: ActorRef[]; targetsRemaining: number | null; reason: string | null
}
export type RecoveryPage = { v: 1; items: RecoveryItem[]; next: string | null }
const LIST_LIMIT = 1024 * 1024
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const STAGING = new RegExp(`^\\.${UUID}\\.tmp\\.${UUID}$`)

function invalid(message: string): never { throw new CliError(`invalid recovery record: ${message}`, 2) }
function id(value: string): string { if (!isUuid(value)) invalid("expected a canonical UUID"); return value }
function entry(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && !/[/\0]/.test(value) && value !== "." && value !== ".."
}
function cursor(value: string): EntryKey {
  try {
    if (value.length > 4096) invalid("invalid list cursor")
    const bytes = Buffer.from(value, "base64url")
    if (bytes.toString("base64url") !== value) invalid("invalid list cursor")
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (typeof raw !== "object" || raw === null) invalid("invalid list cursor")
    const row = raw as Record<string, unknown>
    if (Object.keys(row).length !== 3 || row["v"] !== 1 || !entry(row["incarnationEntry"]) || row["incarnationEntry"] === "" || !entry(row["fileEntry"])) invalid("invalid list cursor")
    const key: EntryKey = { v: 1, incarnationEntry: row["incarnationEntry"], fileEntry: row["fileEntry"] }
    if (canonicalJson(key) !== bytes.toString("utf8")) invalid("noncanonical list cursor")
    return key
  } catch(error) { if (error instanceof CliError) throw error; return invalid("invalid list cursor") }
}
function encode(key: EntryKey): string { return Buffer.from(canonicalJson(key)).toString("base64url") }
function compare(a: EntryKey, b: EntryKey): number {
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

async function directory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) invalid(`expected private real directory: ${path}`)
    return true
  } catch(error) { if (isErrno(error, "ENOENT")) return false; throw error }
}

async function flushDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

/**
 * Flush every ancestor of `path` up to the filesystem root. A failed earlier publication may have created
 * directories whose parent entry never reached disk; existence alone does not prove that flush.
 * Any failure, including EACCES on a write-and-search-only parent, refuses dispatch: TTT may have created
 * the entry inside it.
 */
async function flushChain(path: string): Promise<void> {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    await flushDirectory(dir)
    if (dirname(dir) === dir) return
  }
}

/** Create missing directories from their nearest existing parent, flushing each new entry before use. */
async function establish(path: string): Promise<void> {
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid(`not a real directory: ${path}`)
  } catch(error) {
    if (!isErrno(error, "ENOENT")) throw error
    await establish(dirname(path))
    try { await mkdir(path, { mode: 0o700 }) } catch(cause) { if (!isErrno(cause, "EEXIST")) throw cause }
    if (!await directory(path)) invalid(`directory disappeared: ${path}`)
    await flushDirectory(dirname(path))
  }
}

/** One selected home's local immutable intent files. No method opens the application database. */
export class RecoveryStore {
  readonly home: string
  private readonly root: string

  private constructor(home: string) { this.home = home; this.root = join(home, "recovery") }

  static async open(input: string): Promise<RecoveryStore> {
    let selected = resolve(input)
    const suffix: string[] = []
    for (;;) {
      try { selected = join(await realpath(selected), ...suffix); break } catch(error) {
        if (!isErrno(error, "ENOENT")) throw error
        suffix.unshift(basename(selected))
        const parent = dirname(selected)
        if (parent === selected) throw error
        selected = parent
      }
    }
    await canonicalHome(selected, false)
    return new RecoveryStore(selected)
  }

  async publish(value: unknown): Promise<SavedRequest> {
    const { request, registration } = this.parse(value)
    const text = canonicalJson(registration === null ? request : { ...request, registration })
    await establish(this.home)
    await canonicalHome(this.home, false)
    await establish(this.root)
    await directory(this.root)
    const folder = join(this.root, request.incarnation)
    await establish(folder)
    await directory(folder)
    const stage = join(folder, `.${request.requestId}.tmp.${randomUUID()}`)
    const handle = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
    // Every failure leaves its staging/published evidence. No overwrite, promotion or automatic deletion.
    await link(stage, join(folder, `${request.requestId}.json`))
    await unlink(stage)
    await flushChain(stage)
    return this.load(request.requestId, request.incarnation)
  }

  async load(requestId: string, incarnation: string): Promise<SavedRequest> {
    const path = this.path(requestId, incarnation)
    if (!await directory(this.root) || !await directory(dirname(path))) invalid(`record not found: ${incarnation}/${requestId}`)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await handle.stat()
      if (!before.isFile() || (before.mode & 0o077) !== 0 || before.size > REQUEST_LIMIT) invalid(`unexpected file type, mode or size: ${path}`)
      const bytes = Buffer.alloc(before.size + 1)
      let length = 0
      while (length < bytes.length) {
        const read = await handle.read(bytes, length, bytes.length - length, length)
        if (read.bytesRead === 0) break
        length += read.bytesRead
      }
      const after = await handle.stat()
      const current = await lstat(path)
      if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || current.dev !== before.dev || current.ino !== before.ino || current.mtimeMs !== after.mtimeMs) invalid(`record changed while reading: ${path}`)
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length))
      const { request, registration } = this.parse(text)
      const canonical = canonicalJson(registration === null ? request : { ...request, registration })
      if (request.requestId !== requestId || request.incarnation !== incarnation || canonical !== text) invalid(`path or canonical bytes differ: ${path}`)
      return { request, registration, text, dev: before.dev, ino: before.ino }
    } finally { await handle.close() }
  }

  async select(requestId: string, incarnation?: string): Promise<SavedRequest | null> {
    id(requestId)
    if (incarnation !== undefined) {
      id(incarnation)
      if (!await directory(this.root) || !await directory(join(this.root, incarnation)) || !await this.exists(requestId, incarnation)) return null
      return this.load(requestId, incarnation)
    }
    if (!await directory(this.root)) return null
    let found: string | undefined
    const dir = await opendir(this.root)
    for await (const item of dir) {
      if (!isUuid(item.name)) continue
      const folder = join(this.root, item.name)
      if (!item.isDirectory()) continue
      if (!await directory(folder) || !await this.exists(requestId, item.name)) continue
      if (found !== undefined) invalid("request exists in several incarnations; supply --incarnation")
      found = item.name
    }
    return found === undefined ? null : this.load(requestId, found)
  }

  /** Revalidate exact saved evidence and flush it again. Publication may previously have failed its last flush. */
  async confirm(saved: SavedRequest): Promise<void> {
    const { request } = this.parse(saved.text)
    const current = await this.load(request.requestId, request.incarnation)
    this.same(saved, current)
    const path = this.path(request.requestId, request.incarnation)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== saved.dev || stat.ino !== saved.ino) invalid("record replaced before flush")
      await handle.sync()
    } finally { await handle.close() }
    await flushChain(path)
  }

  /** Remove only the exact file named by `ref`: same inode and same canonical-byte digest after a fresh load. */
  async remove(ref: RecordRef): Promise<void> {
    const path = this.path(ref.requestId, ref.incarnation)
    try {
      const current = await this.load(ref.requestId, ref.incarnation)
      if (current.dev !== ref.dev || current.ino !== ref.ino || digest(current.text) !== ref.sha256) invalid("record changed since it was selected")
    } catch(error) {
      if (isErrno(error, "ENOENT")) { await flushDirectory(dirname(path)); return }
      throw error
    }
    try { await unlink(path) } catch(error) { if (!isErrno(error, "ENOENT")) throw error }
    await flushDirectory(dirname(path))
  }

  async list(options: { max?: number; after?: string } = {}): Promise<RecoveryPage> {
    const max = options.max ?? 50
    if (!Number.isSafeInteger(max) || max < 1 || max > 1000) throw new CliError("--max must be between 1 and 1000", 2)
    const after = options.after === undefined ? undefined : cursor(options.after)
    if (!await directory(this.root)) return { v: 1, items: [], next: null }
    const keys = await this.pageKeys(max + 1, after)
    const items: RecoveryItem[] = []
    let last: EntryKey | undefined
    // Running size of `{"v":1,"items":[...],"next":NEXT}` plus LF; one stringify per item, not per prefix.
    let bytes = Buffer.byteLength("{\"v\":1,\"items\":[],\"next\":}") + 1
    for (const key of keys.slice(0, max)) {
      const item = await this.summary(key)
      const size = Buffer.byteLength(JSON.stringify(item)) + (items.length > 0 ? 1 : 0)
      if (bytes + size + Buffer.byteLength(JSON.stringify(encode(key))) > LIST_LIMIT) break
      items.push(item)
      bytes += size
      last = key
    }
    if (keys.length > 0 && last === undefined) throw new CliError("recovery summary exceeds output limit", 2)
    return { v: 1, items, next: keys.length > items.length && last !== undefined ? encode(last) : null }
  }

  private path(requestId: string, incarnation: string): string { return join(this.root, id(incarnation), `${id(requestId)}.json`) }
  private parse(value: unknown): { request: RequestV1; registration: RegistrationV1 | null } {
    try { return parseClaimedRequest(value) } catch(error) { return invalid(error instanceof Error ? error.message : String(error)) }
  }
  private same(a: SavedRequest, b: SavedRequest): void {
    if (a.text !== b.text || a.dev !== b.dev || a.ino !== b.ino) invalid("record changed since it was selected")
  }
  private async exists(requestId: string, incarnation: string): Promise<boolean> {
    try { await lstat(this.path(requestId, incarnation)); return true } catch(error) { if (isErrno(error, "ENOENT")) return false; throw error }
  }

  /** Scan names with O(page) retained keys, never an array of the whole pending history. */
  private async pageKeys(max: number, after: EntryKey | undefined): Promise<EntryKey[]> {
    const keys: EntryKey[] = []
    const keep = (incarnationEntry: string, fileEntry: string): void => {
      const key: EntryKey = { v: 1, incarnationEntry, fileEntry }
      if (after !== undefined && compare(key, after) <= 0) return
      const position = keys.findIndex((item) => compare(key, item) < 0)
      if (position < 0) { if (keys.length < max) keys.push(key) }
      else keys.splice(position, 0, key)
      if (keys.length > max) keys.pop()
    }
    for await (const item of await opendir(this.root)) {
      if (!isUuid(item.name) || !item.isDirectory()) { keep(item.name, ""); continue }
      try {
        await directory(join(this.root, item.name))
        for await (const file of await opendir(join(this.root, item.name))) keep(item.name, file.name)
      } catch(error) {
        if (!isErrno(error, "ENOENT") && !(error instanceof CliError)) throw error
        keep(item.name, "")
      }
    }
    return keys
  }

  private async summary(key: EntryKey): Promise<RecoveryItem> {
    const path = key.fileEntry === "" ? key.incarnationEntry : `${key.incarnationEntry}/${key.fileEntry}`
    const item: RecoveryItem = { path: clip(path), condition: "invalid", requestId: null, incarnation: null,
      op: null, actor: null, targets: [], targetsRemaining: null, reason: "unexpected recovery entry" }
    if (!isUuid(key.incarnationEntry) || key.fileEntry === "") return item
    if (STAGING.test(key.fileEntry)) {
      try {
        if (!await directory(join(this.root, key.incarnationEntry))) return { ...item, condition: "changed", reason: "directory disappeared" }
        const stat = await lstat(join(this.root, path))
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return item
        return { ...item, condition: "staging", reason: "interrupted preparation; never dispatched by recovery" }
      } catch(error) { if (isErrno(error, "ENOENT")) return { ...item, condition: "changed", reason: "entry disappeared" }; throw error }
    }
    if (!key.fileEntry.endsWith(".json") || !isUuid(key.fileEntry.slice(0, -5))) return item
    try {
      const { request } = await this.load(key.fileEntry.slice(0, -5), key.incarnationEntry)
      const targets = "targets" in request.input ? request.input.targets : []
      return { ...item, condition: "pending", requestId: request.requestId, incarnation: request.incarnation,
        op: request.op, actor: request.input.actor, targets: targets.slice(0, 16), targetsRemaining: targets.length - Math.min(16, targets.length), reason: null }
    } catch(error) {
      if (isErrno(error, "EACCES") || isErrno(error, "EIO")) throw error
      return { ...item, condition: isErrno(error, "ENOENT") ? "changed" : "invalid", reason: clip(error instanceof Error ? error.message : String(error)) }
    }
  }
}

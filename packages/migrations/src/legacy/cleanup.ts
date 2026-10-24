import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib"

import { legacySourceDigest } from "./digest.ts"
import { SourceOutcome } from "./scan.ts"

/**
 * Product ZIP32 limits, chosen from the measured legacy home (~24 KB, 19 receipts, FND-149) with a wide
 * margin for growth. They stay well below ZIP32's 4 GiB/65 535-entry ceilings, so the writer never guesses.
 */
export const BACKUP_BYTES_LIMIT = 64 * 1024 * 1024
export const BACKUP_ENTRY_LIMIT = 8192
export const BACKUP_NAME_LIMIT = 1024
const LEGACY_SETTINGS = ["settings.jsonc", "settings.json"] as const
const UTF8_FLAG = 0x0800
const HASH_CHUNK = 64 * 1024
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** Caller-supplied consent. `none` means no interactive terminal, which never authorizes removal. */
export type CleanupConsent = "yes" | "no" | "none"
export type CleanupOutcome = {
  removed: string[]
  backup: { path: string; bytes: number; entries: number } | null
  retained: boolean
  guidance: string
}

/**
 * Optional post-import archive and source removal. `backup` alone writes a verified archive and keeps the
 * sources. Removal needs `cleanup` plus `yes` consent, matching sources to the committed import digest, and
 * a readback-verified archive when one was requested. The DB, config and layouts never move.
 */
export function cleanupLegacy(home: string, options: {
  now: string
  backup: boolean
  cleanup: boolean
  consent: CleanupConsent
  expectedSourceDigest: string
}): CleanupOutcome {
  if (!STAMP.test(options.now) || new Date(options.now).toISOString() !== options.now) {
    throw new Error("cleanup refused: time must be a canonical UTC timestamp")
  }
  const sources = legacySources(home)
  if (sources.length === 0) return { removed: [], backup: null, retained: true, guidance: "no old boards or settings to remove" }
  const settings = settingsSnapshot(home, sources)
  let boardsDigest: string | null = null
  if (sources.includes("boards")) {
    const current = legacySourceDigest(join(home, "boards"))
    if (current.scan.entries.some((entry) => entry.outcome === SourceOutcome.Blocking)) {
      throw new Error("cleanup refused: source scan reports blocking entries; DB kept and sources preserved")
    }
    if (current.digest !== options.expectedSourceDigest) {
      throw new Error("cleanup refused: sources changed after the import; DB kept and sources preserved")
    }
    boardsDigest = current.digest
  }
  // Every source is type-validated before any archive or removal; ZIP limits apply only when archiving.
  const entries = options.backup ? collect(home, sources, true) : collect(home, sources, false)
  const backup = options.backup ? publishZip(home, entries, options.now) : null
  if (!options.cleanup) {
    return { removed: [], backup, retained: true, guidance: backup ? "archive verified; sources kept" : "sources kept" }
  }
  if (options.consent !== "yes") {
    const guidance = options.consent === "none"
      ? "no interactive terminal; sources kept. Rerun with --cleanup to remove the old boards and settings"
      : "sources kept"
    return { removed: [], backup, retained: true, guidance }
  }
  // Recheck inventory and bytes immediately before removal: a change after the archive must not be deleted.
  if (boardsDigest !== null && legacySourceDigest(join(home, "boards")).digest !== boardsDigest) {
    throw new Error("cleanup refused: sources changed before removal; nothing was deleted")
  }
  if (!sameSettings(home, settings)) throw new Error("cleanup refused: old settings changed before removal; nothing was deleted")
  const removed: string[] = []
  let failed: string | null = null
  try {
    for (const entry of sources) {
      failed = entry
      rmSync(join(home, entry), { recursive: true, force: true })
      failed = null
      removed.push(entry)
    }
    fsyncDirectory(home)
  } catch(error) {
    throw new Error(`cleanup incomplete: removed ${removed.join(", ") || "nothing"}; removal stopped at ${failed ?? "the directory flush"} (${message(error)}); DB remains committed and remaining sources need inspection`, { cause: error })
  }
  return { removed: sources, backup, retained: false, guidance: "old boards and settings removed" }
}

/** Frozen bytes of the old settings files, compared again before removal. */
function settingsSnapshot(home: string, sources: string[]): Map<string, string> {
  const snapshot = new Map<string, string>()
  for (const name of sources) {
    if (name === "boards") continue
    snapshot.set(name, hashFileStable(join(home, name), name))
  }
  return snapshot
}

function sameSettings(home: string, snapshot: Map<string, string>): boolean {
  for (const [name, digest] of snapshot) {
    try {
      if (hashFileStable(join(home, name), name) !== digest) return false
    } catch { return false }
  }
  return true
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error) }

/** Relative names of removable legacy sources that actually exist, in a stable order. */
export function legacySources(home: string): string[] {
  const present: string[] = []
  if (lstatSync(join(home, "boards"), { throwIfNoEntry: false }) !== undefined) present.push("boards")
  for (const name of LEGACY_SETTINGS) if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) present.push(name)
  return present
}

type Entry = { name: string; body: Buffer; packed: Buffer; crc: number; offset: number; local: Buffer }

function publishZip(home: string, entries: Entry[], now: string): { path: string; bytes: number; entries: number } {
  const destination = join(home, `ttt-backup-${now.replace(/[-:.TZ]/g, "")}.zip`)
  // Never replace an unrelated file: the archive is published only when its name is free.
  if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) throw new Error(`backup refused: destination exists: ${destination}`)
  const zip = zip32(entries)
  writeFileSync(destination, zip, { flag: "wx", mode: 0o600 })
  const fd = openSync(destination, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
  // Verify the published artifact itself, not the in-memory buffer: a short or corrupt write keeps sources.
  const published = lstatSync(destination)
  if (!published.isFile() || published.size !== zip.length) throw new Error("backup refused: published archive length differs")
  const readback = readRegular(destination, "archive readback", BACKUP_BYTES_LIMIT * 2)
  if (readback.length !== zip.length) throw new Error("backup refused: published archive readback length differs")
  assertArchiveEncoding(zip, readback)
  verifyZip(readback, entries)
  fsyncDirectory(home)
  return { path: destination, bytes: zip.length, entries: entries.length }
}

/** Compares the published bytes with the encoded archive; a changed byte or unusable method refuses. */
export function assertArchiveEncoding(encoded: Buffer, published: Buffer): void {
  if (!published.equals(encoded)) throw new Error("backup refused: published archive differs from the encoded archive")
  const end = endRecord(encoded)
  const count = encoded.readUInt16LE(end + 10)
  let offset = encoded.readUInt32LE(end + 16)
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > end || encoded.readUInt32LE(offset) !== 0x02014b50) throw new Error("backup refused: central directory is corrupt")
    if (encoded.readUInt16LE(offset + 10) !== 8) throw new Error("backup refused: central directory method is not deflate")
    const nameLength = encoded.readUInt16LE(offset + 28)
    const local = encoded.readUInt32LE(offset + 42)
    if (local + 30 > encoded.length || encoded.readUInt32LE(local) !== 0x04034b50 || encoded.readUInt16LE(local + 8) !== 8) {
      throw new Error("backup refused: local header method is not deflate")
    }
    offset += 46 + nameLength + encoded.readUInt16LE(offset + 30) + encoded.readUInt16LE(offset + 32)
  }
}

function endRecord(zip: Buffer): number {
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) return offset
  }
  throw new Error("backup refused: archive has no end record")
}

/** Validates one archive entry name, used for every entry type before allocation. */
export function assertBackupEntryName(name: string): void {
  if (Buffer.byteLength(name) > BACKUP_NAME_LIMIT) throw new Error(`backup refused: entry name exceeds ${BACKUP_NAME_LIMIT} bytes: ${name}`)
  const control = /\p{Cc}/u.test(name)
  if (/(^|\/)\.\.?(\/|$)/.test(name) || control || name.includes("\\")) {
    throw new Error(`backup refused: unsafe entry name: ${name}`)
  }
}

/** Walks the selected source paths, refusing links and special files; archive limits apply only when reading. */
function collect(home: string, sources: string[], read: boolean): Entry[] {
  const found: { name: string; path: string; directory: boolean }[] = []
  let bytes = 0
  const check = (name: string): void => {
    if (!read) return
    assertBackupEntryName(name)
    if (found.length >= BACKUP_ENTRY_LIMIT) throw new Error(`backup refused: more than ${BACKUP_ENTRY_LIMIT} entries`)
  }
  const visit = (path: string, name: string): void => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw new Error(`source refused: symbolic link: ${name}`)
    if (stat.isDirectory()) {
      check(`${name}/`)
      found.push({ name: `${name}/`, path, directory: true })
      for (const child of readdirSync(path).sort()) visit(join(path, child), `${name}/${child}`)
      return
    }
    if (!stat.isFile()) throw new Error(`source refused: special file: ${name}`)
    check(name)
    if (read) {
      bytes += stat.size
      if (bytes > BACKUP_BYTES_LIMIT) throw new Error(`backup refused: sources exceed the ${BACKUP_BYTES_LIMIT} byte limit`)
    }
    found.push({ name, path, directory: false })
  }
  for (const source of sources) visit(join(home, source), source)
  if (!read) return []
  const entries: Entry[] = []
  let offset = 0
  for (const { name, path, directory } of found) {
    const body = directory ? Buffer.alloc(0) : readRegular(path, name)
    const packed = deflateRawSync(body)
    const nameBytes = Buffer.from(name, "utf8")
    const crc = crc32(body)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(UTF8_FLAG, 6)
    header.writeUInt16LE(8, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(0x21, 12)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(packed.length, 18)
    header.writeUInt32LE(body.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    header.writeUInt16LE(0, 28)
    entries.push({ name, body, packed, crc, offset, local: Buffer.concat([header, nameBytes, packed]) })
    offset += header.length + nameBytes.length + packed.length
  }
  return entries
}

/** Minimal ZIP32 writer: deflated entries, fixed DOS timestamp, UTF-8 names, no ZIP64 or streaming claim. */
function zip32(entries: Entry[]): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8")
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(UTF8_FLAG, 8)
    record.writeUInt16LE(8, 10)
    record.writeUInt16LE(0, 12)
    record.writeUInt16LE(0x21, 14)
    record.writeUInt32LE(entry.crc, 16)
    record.writeUInt32LE(entry.packed.length, 20)
    record.writeUInt32LE(entry.body.length, 24)
    record.writeUInt16LE(nameBytes.length, 28)
    record.writeUInt16LE(0, 30)
    record.writeUInt16LE(0, 32)
    record.writeUInt16LE(0, 34)
    record.writeUInt16LE(0, 36)
    record.writeUInt32LE(0, 38)
    record.writeUInt32LE(entry.offset, 42)
    chunks.push(entry.local)
    central.push(record, nameBytes)
  }
  const body = Buffer.concat(chunks)
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(body.length, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([body, directory, end])
}

/** Opens one regular file without following links; a FIFO swap cannot hang (O_NONBLOCK). */
function openRegular(path: string, name: string): { fd: number; size: number; ino: number; mtimeMs: number } {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch(error) {
    if (isErrnoCode(error, "ELOOP")) throw new Error(`source refused: symbolic link: ${name}`, { cause: error })
    throw error
  }
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) throw new Error(`source refused: not a regular file: ${name}`)
    return { fd, size: before.size, ino: before.ino, mtimeMs: before.mtimeMs }
  } catch(error) {
    closeSync(fd)
    throw error
  }
}

/** Refuses a file that changed while it was read, using the identity captured at open. */
function assertUnchanged(fd: number, opened: { size: number; ino: number; mtimeMs: number }, total: number, name: string): void {
  const after = fstatSync(fd)
  if (total !== opened.size || after.size !== opened.size || after.ino !== opened.ino || after.mtimeMs !== opened.mtimeMs) {
    throw new Error(`source refused: source changed while reading: ${name}`)
  }
}

/** Hashes one regular file in fixed-size chunks without following links or trusting its size. */
function hashFileStable(path: string, name: string): string {
  const opened = openRegular(path, name)
  try {
    const hash = createHash("sha256")
    const chunk = Buffer.alloc(HASH_CHUNK)
    let total = 0
    for (;;) {
      const read = readSync(opened.fd, chunk, 0, chunk.length, total)
      if (read === 0) break
      hash.update(chunk.subarray(0, read))
      total += read
    }
    assertUnchanged(opened.fd, opened, total, name)
    return hash.digest("hex")
  } finally { closeSync(opened.fd) }
}

/**
 * Reads one regular file without following links, bounded to `size + 1` so growth cannot defeat the limit.
 * Type, size, inode and mtime must match before and after the read; a FIFO swap cannot hang (O_NONBLOCK).
 */
function readRegular(path: string, name: string, max = BACKUP_BYTES_LIMIT): Buffer {
  const opened = openRegular(path, name)
  try {
    if (opened.size > max) throw new Error(`source refused: source exceeds the ${max} byte limit: ${name}`)
    const buffer = Buffer.alloc(opened.size + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(opened.fd, buffer, length, buffer.length - length, length)
      if (read === 0) break
      length += read
    }
    assertUnchanged(opened.fd, opened, length, name)
    return buffer.subarray(0, length)
  } finally { closeSync(opened.fd) }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

/** Reads an archive back: entry names, order, sizes, CRCs and inflated bytes must match. */
function verifyZip(zip: Buffer, entries: Entry[]): void {
  let end = -1
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) { end = offset; break }
  }
  if (end < 0) throw new Error("backup refused: archive has no end record")
  if (zip.readUInt16LE(end + 10) !== entries.length) throw new Error("backup refused: archive entry count differs")
  const directoryOffset = zip.readUInt32LE(end + 16)
  if (directoryOffset >= end || directoryOffset > zip.length) throw new Error("backup refused: central directory offset is corrupt")
  let offset = directoryOffset
  for (const entry of entries) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error("backup refused: central directory is corrupt")
    const nameLength = zip.readUInt16LE(offset + 28)
    const extra = zip.readUInt16LE(offset + 30)
    const comment = zip.readUInt16LE(offset + 32)
    if (zip.toString("utf8", offset + 46, offset + 46 + nameLength) !== entry.name) throw new Error(`backup refused: entry name differs: ${entry.name}`)
    if (zip.readUInt32LE(offset + 16) !== entry.crc) throw new Error(`backup refused: entry CRC differs: ${entry.name}`)
    const local = zip.readUInt32LE(offset + 42)
    const packed = zip.readUInt32LE(offset + 20)
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`backup refused: local header is corrupt: ${entry.name}`)
    if (zip.toString("utf8", local + 30, local + 30 + zip.readUInt16LE(local + 26)) !== entry.name) {
      throw new Error(`backup refused: local header name differs: ${entry.name}`)
    }
    if (zip.readUInt16LE(local + 8) !== 8) throw new Error(`backup refused: local header method differs: ${entry.name}`)
    if (zip.readUInt32LE(local + 14) !== entry.crc || zip.readUInt32LE(local + 18) !== packed) {
      throw new Error(`backup refused: local header fields differ: ${entry.name}`)
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const size = zip.readUInt32LE(offset + 24)
    if (size !== entry.body.length || size > BACKUP_BYTES_LIMIT) throw new Error(`backup refused: entry size differs: ${entry.name}`)
    if (start + packed > end) throw new Error(`backup refused: entry data is truncated: ${entry.name}`)
    if (!inflateRawSync(zip.subarray(start, start + packed), { maxOutputLength: Math.max(1, size) }).equals(entry.body)) {
      throw new Error(`backup refused: entry bytes differ: ${entry.name}`)
    }
    offset += 46 + nameLength + extra + comment
  }
  if (offset !== end) throw new Error("backup refused: central directory size differs")
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

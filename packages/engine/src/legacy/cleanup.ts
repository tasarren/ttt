import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { isErrno } from "@ttt/core"
import { unzipSync, zipSync } from "fflate"
import type { Zippable } from "fflate"

import { legacySourceDigest } from "./digest.ts"
import { SourceOutcome } from "./scan.ts"

/**
 * Product ZIP32 limits, chosen from the measured legacy home (~24 KB, 19 receipts, FND-149) with a wide
 * margin for growth. They stay well below ZIP32's 4 GiB/65 535-entry ceilings, so the archive never needs ZIP64.
 */
const BACKUP_BYTES_LIMIT = 64 * 1024 * 1024
const BACKUP_ENTRY_LIMIT = 8192
const BACKUP_NAME_LIMIT = 1024
const LEGACY_SETTINGS = ["settings.jsonc", "settings.json"] as const
const HASH_CHUNK = 64 * 1024
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** Caller-supplied consent. `none` means no interactive terminal, which never authorizes removal. */
export type CleanupConsent = "yes" | "no" | "none"
export type CleanupOptions = {
  now: string
  backup: boolean
  cleanup: boolean
  consent: CleanupConsent
  expectedSourceDigest: string
}
export type CleanupOutcome = {
  removed: string[]
  backup: ArchiveSummary | null
  retained: boolean
  guidance: string
}

/**
 * Optional post-import archive and source removal. `backup` alone writes a verified archive and keeps the
 * sources. Removal needs `cleanup` plus `yes` consent, matching sources to the committed import digest, and
 * a readback-verified archive when one was requested. The DB, config and layouts never move.
 */
export function cleanupLegacy(home: string, options: CleanupOptions): CleanupOutcome {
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
    fsyncFile(home)
  } catch(error) {
    const removedText = removed.length > 0 ? removed.join(", ") : "nothing"
    const stoppedAt = failed ?? "the directory flush"
    throw new Error(`cleanup incomplete: removed ${removedText}; removal stopped at ${stoppedAt} (${message(error)}); `
      + "DB remains committed and remaining sources need inspection", { cause: error })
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
function legacySources(home: string): string[] {
  const present: string[] = []
  if (lstatSync(join(home, "boards"), { throwIfNoEntry: false }) !== undefined) present.push("boards")
  for (const name of LEGACY_SETTINGS) if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) present.push(name)
  return present
}

type Entry = { name: string; body: Buffer }
type ArchiveSummary = { path: string; bytes: number; entries: number }

/** ZIP stores DOS times from 1980; a fixed stamp keeps the archive bytes a function of the sources alone. */
const ZIP_EPOCH = new Date(1980, 0, 1)
const ZIP_DEFLATE = 8

function publishZip(home: string, entries: Entry[], now: string): ArchiveSummary {
  const destination = join(home, `ttt-backup-${now.replace(/[-:.TZ]/g, "")}.zip`)
  // Never replace an unrelated file: the archive is published only when its name is free.
  if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`backup refused: destination exists: ${destination}`)
  }
  const files: Zippable = {}
  for (const entry of entries) files[entry.name] = entry.body
  const zip = Buffer.from(zipSync(files, { mtime: ZIP_EPOCH }))
  writeFileSync(destination, zip, { flag: "wx", mode: 0o600 })
  fsyncFile(destination)
  // Verify the published artifact itself, not the in-memory buffer: a short or corrupt write keeps sources.
  const published = lstatSync(destination)
  if (!published.isFile() || published.size !== zip.length) throw new Error("backup refused: published archive length differs")
  const readback = readRegular(destination, "archive readback", BACKUP_BYTES_LIMIT * 2)
  if (readback.length !== zip.length) throw new Error("backup refused: published archive readback length differs")
  if (!readback.equals(zip)) throw new Error("backup refused: published archive differs from the encoded archive")
  verifyZip(readback, entries)
  fsyncFile(home)
  return { path: destination, bytes: zip.length, entries: entries.length }
}

/** Reads an archive back: every entry deflated, names in order, and inflated bytes equal to the sources. */
function verifyZip(zip: Buffer, entries: Entry[]): void {
  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(zip, {
      filter: (file) => {
        if (file.compression !== ZIP_DEFLATE) throw new Error("backup refused: central directory method is not deflate")
        return true
      },
    })
  } catch(error) {
    if (error instanceof Error && error.message.startsWith("backup refused:")) throw error
    throw new Error(`backup refused: archive is corrupt (${message(error)})`, { cause: error })
  }
  const names = Object.keys(unzipped)
  if (names.length !== entries.length) throw new Error("backup refused: archive entry count differs")
  entries.forEach((entry, position) => {
    if (names[position] !== entry.name) throw new Error(`backup refused: entry name differs: ${entry.name}`)
    const body = unzipped[entry.name]
    if (body === undefined || !Buffer.from(body).equals(entry.body)) throw new Error(`backup refused: entry bytes differ: ${entry.name}`)
  })
}

/** Validates one archive entry name, used for every entry type before allocation. */
function assertBackupEntryName(name: string): void {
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
  return found.map(({ name, path, directory }) => ({ name, body: directory ? Buffer.alloc(0) : readRegular(path, name) }))
}

/** Opens one regular file without following links; a FIFO swap cannot hang (O_NONBLOCK). */
function openRegular(path: string, name: string): { fd: number; size: number; ino: number; mtimeMs: number } {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch(error) {
    if (isErrno(error, "ELOOP")) throw new Error(`source refused: symbolic link: ${name}`, { cause: error })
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

function fsyncFile(path: string): void {
  const fd = openSync(path, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

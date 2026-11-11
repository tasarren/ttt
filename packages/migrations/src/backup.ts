import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { SCHEMA_VERSION, canonicalJson, inspectStore, snapshotStore } from "@ttt/board"

// Snapshot format: .orchestrator/plans/v0.2.1/SPEC.md#offline-import-and-db-restore (backup manifest).

export const BACKUP_FORMAT = 1
export const BACKUP_DATABASE = "ttt.sqlite"
export const BACKUP_MANIFEST = "manifest.json"
const MANIFEST_LIMIT = 4096
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type BackupManifest = {
  format: typeof BACKUP_FORMAT
  database: typeof BACKUP_DATABASE
  schemaVersion: number
  incarnation: string
  createdAt: string
  bytes: number
  sha256: string
}

/** A verified backup: the manifest, its exact text and the absolute database path it describes. */
export type VerifiedBackup = { manifest: BackupManifest; manifestSha256: string; databasePath: string; manifestPath: string }

export function flushPath(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** UTF-8 text of a regular file of at most `limit` bytes, opened without following a final symlink. */
export function readSmallFile(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) throw new Error(`not a regular file of at most ${String(limit)} bytes: ${path}`)
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd))
  } finally { closeSync(fd) }
}

/** Size and SHA-256 of a regular file, read without following a final symlink. */
export function fileDigest(path: string): { bytes: number; sha256: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const hash = createHash("sha256")
    const buffer = Buffer.alloc(1024 * 1024)
    let bytes = 0
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read))
      bytes += read
    }
    return { bytes, sha256: hash.digest("hex") }
  } finally { closeSync(fd) }
}

/**
 * Writes a verified snapshot of a stopped store into a new directory `target`. The caller holds the home's
 * ownership lock. The database is copied, checked and flushed before `manifest.json` is published without
 * replacement; a directory without a manifest is incomplete and restore refuses it.
 */
export function backupStore(options: { databasePath: string; target: string; now: string }): BackupManifest {
  const target = resolve(options.target)
  mkdirSync(target, { mode: 0o700 })
  flushPath(dirname(target))
  const database = join(target, BACKUP_DATABASE)
  const copy = snapshotStore(options.databasePath, database)
  const { bytes, sha256 } = fileDigest(database)
  flushPath(target)
  const manifest: BackupManifest = { format: BACKUP_FORMAT, database: BACKUP_DATABASE, schemaVersion: copy.schemaVersion,
    incarnation: copy.incarnation, createdAt: options.now, bytes, sha256 }
  parseManifest(canonicalJson(manifest))
  const staging = join(target, `.${BACKUP_MANIFEST}.tmp`)
  writeFileSync(staging, canonicalJson(manifest), { flag: "wx", mode: 0o600, flush: true })
  linkSync(staging, join(target, BACKUP_MANIFEST))
  unlinkSync(staging)
  flushPath(target)
  return manifest
}

/** Validates a complete backup directory: manifest fields, database size/digest and the store's own facts. */
export function verifyBackup(path: string): VerifiedBackup {
  const directory = resolve(path)
  const manifestPath = join(directory, BACKUP_MANIFEST)
  if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) throw new Error(`backup is incomplete: ${manifestPath} is missing`)
  const text = readSmallFile(manifestPath, MANIFEST_LIMIT)
  const manifest = parseManifest(text)
  const databasePath = join(directory, manifest.database)
  const stat = lstatSync(databasePath, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isFile()) throw new Error(`backup database is missing or not a regular file: ${databasePath}`)
  const actual = fileDigest(databasePath)
  if (actual.bytes !== manifest.bytes || actual.sha256 !== manifest.sha256) throw new Error("backup database differs from its manifest size or SHA-256")
  const store = inspectStore(databasePath)
  if (store.incarnation !== manifest.incarnation) throw new Error("backup database incarnation differs from its manifest")
  if (store.schemaVersion !== manifest.schemaVersion) throw new Error("backup database schema differs from its manifest")
  return { manifest, manifestSha256: createHash("sha256").update(text).digest("hex"), databasePath, manifestPath }
}

function parseManifest(text: string): BackupManifest {
  let raw: unknown
  try { raw = JSON.parse(text) } catch(error) { throw new Error("backup manifest is not JSON", { cause: error }) }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("backup manifest must be an object")
  const row = raw as Record<string, unknown>
  const keys = Object.keys(row).sort().join(",")
  if (keys !== "bytes,createdAt,database,format,incarnation,schemaVersion,sha256" || canonicalJson(row) !== text) {
    throw new Error("backup manifest has unexpected fields or is not canonical")
  }
  const { format, database, schemaVersion, incarnation, createdAt, bytes, sha256 } = row
  if (format !== BACKUP_FORMAT) throw new Error(`unsupported backup format ${String(format)}`)
  if (database !== BACKUP_DATABASE) throw new Error("backup manifest names an unexpected database file")
  // An older schema restores as-is; the daemon's writer upgrades it on its next open.
  if (typeof schemaVersion !== "number" || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > SCHEMA_VERSION) {
    throw new Error(`backup schema ${String(schemaVersion)} is not readable by this TTT's schema ${String(SCHEMA_VERSION)}`)
  }
  if (typeof incarnation !== "string" || !UUID_RE.test(incarnation)) throw new Error("backup incarnation is not a canonical UUID")
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) throw new Error("backup time is not a canonical UTC timestamp")
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("backup size is invalid")
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("backup SHA-256 is invalid")
  return { format, database, schemaVersion, incarnation, createdAt, bytes, sha256 }
}

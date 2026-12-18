import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { UUID_RE, canonicalJson } from "@ttt/core"
import { EngineStore, SCHEMA_VERSION } from "./database.ts"

const BACKUP_FORMAT = 1
const BACKUP_DATABASE = "ttt.sqlite"
const BACKUP_MANIFEST = "manifest.json"
const MANIFEST_LIMIT = 4096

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
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) {
    throw new Error("backup time is not a canonical UTC timestamp")
  }
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("backup size is invalid")
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("backup SHA-256 is invalid")
  return { format, database, schemaVersion, incarnation, createdAt, bytes, sha256 }
}

const RestorePhase = { Prepared: "prepared", OldMoved: "old-moved", Installed: "installed" } as const
type RestorePhase = (typeof RestorePhase)[keyof typeof RestorePhase]

/** Durable points where a test may stop the process; each follows a flushed rename or record write. */
export const RestoreStep = {
  Prepared: "prepared", OriginalMoved: "original-moved", OldMovedRecorded: "old-moved-recorded",
  ReplacementInstalled: "replacement-installed", InstalledRecorded: "installed-recorded",
} as const
export type RestoreStep = (typeof RestoreStep)[keyof typeof RestoreStep]

/** File names are relative to the home; the record never names a path outside it. */
type RestoreRecord = {
  v: 1
  phase: RestorePhase
  source: { manifest: string; manifestSha256: string; sha256: string; incarnation: string }
  originalIncarnation: string | null
  replacementIncarnation: string
  staged: string
  original: string | null
}

export type RestoreResult = { outcome: "restored" | "rolled-back"; incarnation: string | null; original: string | null }

const RECORD_LIMIT = 8192

export function restorePath(home: string): string { return join(home, "recovery", "restore.json") }

function incarnationOf(path: string): string | null {
  try { return new EngineStore(path).inspect().incarnation } catch { return null }
}

function noSidecars(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const found = lstatSync(`${path}${suffix}`, { throwIfNoEntry: false })
    if (found !== undefined && !(found.isFile() && found.size === 0)) {
      throw new Error(`refusing restore: ${path}${suffix} exists and could replay into another store`)
    }
  }
}

/**
 * Backups and restores of one home's store. A backup is a directory holding a `VACUUM INTO` copy and its
 * canonical manifest. A restore swaps the home's store for a verified backup through durable phase records,
 * so `resume` can finish or roll back an interrupted one. The caller holds the home's ownership lock.
 */
export class StoreBackup {
  readonly home: string
  readonly databasePath: string
  readonly recordPath: string
  readonly recoveryDirectory: string

  constructor(home: string, databasePath = join(home, BACKUP_DATABASE)) {
    this.home = home
    this.databasePath = databasePath
    this.recordPath = restorePath(home)
    this.recoveryDirectory = join(home, "recovery")
  }

  /**
   * Writes a verified snapshot of a stopped store into a new directory `target`. The caller holds the home's
   * ownership lock. The database is copied, checked and flushed before `manifest.json` is published without
   * replacement; a directory without a manifest is incomplete and restore refuses it.
   */
  create(targetPath: string, now: string): BackupManifest {
    const target = resolve(targetPath)
    mkdirSync(target, { mode: 0o700 })
    flushPath(dirname(target))
    const database = join(target, BACKUP_DATABASE)
    const copy = new EngineStore(this.databasePath).snapshot(database)
    const { bytes, sha256 } = fileDigest(database)
    flushPath(target)
    const manifest: BackupManifest = { format: BACKUP_FORMAT, database: BACKUP_DATABASE, schemaVersion: copy.schemaVersion,
      incarnation: copy.incarnation, createdAt: now, bytes, sha256 }
    parseManifest(canonicalJson(manifest))
    const staging = join(target, `.${BACKUP_MANIFEST}.tmp`)
    writeFileSync(staging, canonicalJson(manifest), { flag: "wx", mode: 0o600, flush: true })
    linkSync(staging, join(target, BACKUP_MANIFEST))
    unlinkSync(staging)
    flushPath(target)
    return manifest
  }

  /** Validates a complete backup directory: manifest fields, database size/digest and the store's own facts. */
  static verify(path: string): VerifiedBackup {
    const directory = resolve(path)
    const manifestPath = join(directory, BACKUP_MANIFEST)
    if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) throw new Error(`backup is incomplete: ${manifestPath} is missing`)
    const text = readSmallFile(manifestPath, MANIFEST_LIMIT)
    const manifest = parseManifest(text)
    const databasePath = join(directory, manifest.database)
    const stat = lstatSync(databasePath, { throwIfNoEntry: false })
    if (stat === undefined || !stat.isFile()) throw new Error(`backup database is missing or not a regular file: ${databasePath}`)
    const actual = fileDigest(databasePath)
    if (actual.bytes !== manifest.bytes || actual.sha256 !== manifest.sha256) {
      throw new Error("backup database differs from its manifest size or SHA-256")
    }
    const store = new EngineStore(databasePath).inspect()
    if (store.incarnation !== manifest.incarnation) throw new Error("backup database incarnation differs from its manifest")
    if (store.schemaVersion !== manifest.schemaVersion) throw new Error("backup database schema differs from its manifest")
    return { manifest, manifestSha256: createHash("sha256").update(text).digest("hex"), databasePath, manifestPath }
  }

  /**
   * Replaces `home/ttt.sqlite` with a verified backup under the caller's held ownership lock. Pending
   * envelopes and `run/owner.db` are never touched. The installed copy already has a new incarnation.
   * The original store is kept beside it as `result.original`; restore never deletes it.
   */
  restore(backupPath: string, interrupt?: (step: RestoreStep) => void): RestoreResult {
    if (lstatSync(this.recordPath, { throwIfNoEntry: false }) !== undefined) {
      throw new Error("an interrupted restore exists; run ttt db restore --resume")
    }
    const backup = StoreBackup.verify(backupPath)
    const main = join(this.home, BACKUP_DATABASE)
    let originalIncarnation: string | null = null
    const present = lstatSync(main, { throwIfNoEntry: false })
    if (present !== undefined) {
      if (!present.isFile()) throw new Error(`application store is not a regular file: ${main}`)
      // Recover and checkpoint first: a WAL left beside a different main file could replay into it.
      // An unreadable store may still be replaced; `noSidecars` below refuses any journal it leaves.
      try { new EngineStore(main).settle() } catch { /* see noSidecars before the rename */ }
      originalIncarnation = incarnationOf(main)
    }
    const replacement = randomUUID()
    const record: RestoreRecord = {
      v: 1,
      phase: RestorePhase.Prepared,
      source: {
        manifest: backup.manifestPath,
        manifestSha256: backup.manifestSha256,
        sha256: backup.manifest.sha256,
        incarnation: backup.manifest.incarnation,
      },
      originalIncarnation,
      replacementIncarnation: replacement,
      staged: `${BACKUP_DATABASE}.restore-${replacement}`,
      original: present === undefined ? null : `${BACKUP_DATABASE}.before-restore-${replacement}`,
    }
    mkdirSync(this.recoveryDirectory, { recursive: true, mode: 0o700 })
    this.writeRecord(record, true)
    interrupt?.(RestoreStep.Prepared)
    const staged = join(this.home, record.staged)
    copyFileSync(backup.databasePath, staged, constants.COPYFILE_EXCL)
    const copied = fileDigest(staged)
    if (copied.bytes !== backup.manifest.bytes || copied.sha256 !== backup.manifest.sha256) {
      throw new Error("staged copy differs from the verified backup")
    }
    new EngineStore(staged).replaceIncarnation(replacement)
    flushPath(this.home)
    if (record.original !== null) {
      noSidecars(main)
      renameSync(main, join(this.home, record.original))
      flushPath(this.home)
      interrupt?.(RestoreStep.OriginalMoved)
    }
    this.writeRecord({ ...record, phase: RestorePhase.OldMoved }, false)
    interrupt?.(RestoreStep.OldMovedRecorded)
    noSidecars(main)
    renameSync(staged, main)
    flushPath(this.home)
    interrupt?.(RestoreStep.ReplacementInstalled)
    this.writeRecord({ ...record, phase: RestorePhase.Installed }, false)
    interrupt?.(RestoreStep.InstalledRecorded)
    return this.complete(record)
  }

  /**
   * Resolves an interrupted restore from its record and the files it names. Before installation the
   * original store returns; once the main file holds the replacement incarnation, restore completes.
   * Any state the record cannot explain refuses and deletes nothing.
   */
  resume(): RestoreResult {
    const record = this.readRecord()
    const main = join(this.home, BACKUP_DATABASE)
    const staged = join(this.home, record.staged)
    const original = record.original === null ? null : join(this.home, record.original)
    const exists = (path: string | null): boolean => path !== null && lstatSync(path, { throwIfNoEntry: false }) !== undefined
    noSidecars(main)
    const mainIncarnation = exists(main) ? incarnationOf(main) : null
    if (mainIncarnation === record.replacementIncarnation) {
      if (record.phase === RestorePhase.Prepared || exists(staged) || original !== null && !exists(original)) {
        this.refuse(record, "replacement is installed but staged or original files disagree")
      }
      return this.complete(record)
    }
    if (record.phase === RestorePhase.Installed) this.refuse(record, "the installed store does not hold the replacement incarnation")
    if (exists(main)) {
      // The original never moved: it must be the recorded original, and no aside copy may exist.
      if (exists(original) || record.original === null || mainIncarnation !== record.originalIncarnation) {
        this.refuse(record, "main store is not the recorded original")
      }
    } else if (original !== null) {
      if (!exists(original)) this.refuse(record, "the original store is missing")
      noSidecars(original)
      renameSync(original, main)
      flushPath(this.home)
    }
    // A kill inside replaceIncarnation can leave sidecars of the staged copy; they belong to this restore only.
    for (const path of [staged, `${staged}-wal`, `${staged}-shm`, `${staged}-journal`]) rmSync(path, { force: true })
    flushPath(this.home)
    this.removeRecord()
    return { outcome: "rolled-back", incarnation: record.originalIncarnation, original: null }
  }

  private complete(record: RestoreRecord): RestoreResult {
    const found = new EngineStore(this.databasePath).inspect()
    if (found.incarnation !== record.replacementIncarnation) throw new Error("installed store failed verification; restore record kept")
    this.removeRecord()
    return { outcome: "restored", incarnation: found.incarnation, original: record.original === null ? null : join(this.home, record.original) }
  }

  private refuse(record: RestoreRecord, reason: string): never {
    throw new Error(`cannot resolve restore record (phase ${record.phase}): ${reason}; nothing was changed`)
  }

  /** The first write publishes without replacement; phase updates replace atomically. Both flush first. */
  private writeRecord(record: RestoreRecord, create: boolean): void {
    const path = this.recordPath
    const staging = `${path}.tmp`
    // Only an unpublished or superseded record copy can be left here; the real record is `path`.
    rmSync(staging, { force: true })
    writeFileSync(staging, canonicalJson(record), { flag: "wx", mode: 0o600, flush: true })
    if (create) {
      linkSync(staging, path)
      unlinkSync(staging)
    } else renameSync(staging, path)
    flushPath(this.recoveryDirectory)
  }

  private removeRecord(): void {
    rmSync(`${this.recordPath}.tmp`, { force: true })
    unlinkSync(this.recordPath)
    flushPath(this.recoveryDirectory)
  }

  private readRecord(): RestoreRecord {
    const path = this.recordPath
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) throw new Error("no interrupted restore exists")
    const text = readSmallFile(path, RECORD_LIMIT)
    let raw: unknown
    try { raw = JSON.parse(text) } catch(error) { throw new Error("restore record is not JSON; nothing was changed", { cause: error }) }
    const record = raw as { [Key in keyof RestoreRecord]?: unknown } | null
    const uuid = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value)
    // File names are derived from the replacement incarnation, so the record can never name another path.
    if (typeof record !== "object" || record === null || record.v !== 1
      || !Object.values(RestorePhase).includes(record.phase as RestorePhase)
      || !uuid(record.replacementIncarnation) || !(record.originalIncarnation === null || uuid(record.originalIncarnation))
      || record.staged !== `${BACKUP_DATABASE}.restore-${record.replacementIncarnation}`
      || !(record.original === null || record.original === `${BACKUP_DATABASE}.before-restore-${record.replacementIncarnation}`)
      || typeof record.source !== "object" || record.source === null || canonicalJson(record) !== text) {
      throw new Error("restore record is malformed; nothing was changed")
    }
    return record as RestoreRecord
  }
}

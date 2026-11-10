import { randomUUID } from "node:crypto"
import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { canonicalJson, inspectStore, replaceIncarnation, settleStore } from "@ttt/board"
import { fileDigest, flushPath, readSmallFile, verifyBackup } from "./backup.ts"

// Restore record and ordering: .orchestrator/plans/v0.2.1/SPEC.md#offline-import-and-db-restore.

export const RestorePhase = { Prepared: "prepared", OldMoved: "old-moved", Installed: "installed" } as const
export type RestorePhase = (typeof RestorePhase)[keyof typeof RestorePhase]

/** Durable points where a test may stop the process; each follows a flushed rename or record write. */
export const RestoreStep = {
  Prepared: "prepared", OriginalMoved: "original-moved", OldMovedRecorded: "old-moved-recorded",
  ReplacementInstalled: "replacement-installed", InstalledRecorded: "installed-recorded",
} as const
export type RestoreStep = (typeof RestoreStep)[keyof typeof RestoreStep]

/** File names are relative to the home; the record never names a path outside it. */
export type RestoreRecord = {
  v: 1
  phase: RestorePhase
  source: { manifest: string; manifestSha256: string; sha256: string; incarnation: string }
  originalIncarnation: string | null
  replacementIncarnation: string
  staged: string
  original: string | null
}

export type RestoreResult = { outcome: "restored" | "rolled-back"; incarnation: string | null; original: string | null }

const DATABASE = "ttt.sqlite"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const RECORD_LIMIT = 8192

export function restorePath(home: string): string { return join(home, "recovery", "restore.json") }

/**
 * Replaces `home/ttt.sqlite` with a verified backup under the caller's held ownership lock. Pending
 * envelopes and `run/owner.db` are never touched. The installed copy already has a new incarnation.
 * The original store is kept beside it as `result.original`; restore never deletes it.
 */
export function restoreStore(options: { home: string; backup: string; interrupt?: (step: RestoreStep) => void }): RestoreResult {
  const { home } = options
  if (lstatSync(restorePath(home), { throwIfNoEntry: false }) !== undefined) throw new Error("an interrupted restore exists; run ttt db restore --resume")
  const backup = verifyBackup(options.backup)
  const main = join(home, DATABASE)
  let originalIncarnation: string | null = null
  const present = lstatSync(main, { throwIfNoEntry: false })
  if (present !== undefined) {
    if (!present.isFile()) throw new Error(`application store is not a regular file: ${main}`)
    // Recover and checkpoint first: a WAL left beside a different main file could replay into it.
    // An unreadable store may still be replaced; `noSidecars` below refuses any journal it leaves.
    try { settleStore(main) } catch { /* see noSidecars before the rename */ }
    originalIncarnation = incarnationOf(main)
  }
  const replacement = randomUUID()
  const record: RestoreRecord = {
    v: 1, phase: RestorePhase.Prepared,
    source: { manifest: backup.manifestPath, manifestSha256: backup.manifestSha256, sha256: backup.manifest.sha256, incarnation: backup.manifest.incarnation },
    originalIncarnation, replacementIncarnation: replacement,
    staged: `${DATABASE}.restore-${replacement}`, original: present === undefined ? null : `${DATABASE}.before-restore-${replacement}`,
  }
  mkdirSync(join(home, "recovery"), { recursive: true, mode: 0o700 })
  writeRecord(home, record, true)
  options.interrupt?.(RestoreStep.Prepared)
  const staged = join(home, record.staged)
  copyFileSync(backup.databasePath, staged, constants.COPYFILE_EXCL)
  const copied = fileDigest(staged)
  if (copied.bytes !== backup.manifest.bytes || copied.sha256 !== backup.manifest.sha256) throw new Error("staged copy differs from the verified backup")
  replaceIncarnation(staged, replacement)
  flushPath(home)
  if (record.original !== null) {
    noSidecars(main)
    renameSync(main, join(home, record.original))
    flushPath(home)
    options.interrupt?.(RestoreStep.OriginalMoved)
  }
  writeRecord(home, { ...record, phase: RestorePhase.OldMoved }, false)
  options.interrupt?.(RestoreStep.OldMovedRecorded)
  noSidecars(main)
  renameSync(staged, main)
  flushPath(home)
  options.interrupt?.(RestoreStep.ReplacementInstalled)
  writeRecord(home, { ...record, phase: RestorePhase.Installed }, false)
  options.interrupt?.(RestoreStep.InstalledRecorded)
  return complete(home, record)
}

/**
 * Resolves an interrupted restore from its record and the files it names. Before installation the
 * original store returns; once the main file holds the replacement incarnation, restore completes.
 * Any state the record cannot explain refuses and deletes nothing.
 */
export function resumeRestore(home: string): RestoreResult {
  const record = readRecord(home)
  const main = join(home, DATABASE)
  const staged = join(home, record.staged)
  const original = record.original === null ? null : join(home, record.original)
  const exists = (path: string | null): boolean => path !== null && lstatSync(path, { throwIfNoEntry: false }) !== undefined
  noSidecars(main)
  const mainIncarnation = exists(main) ? incarnationOf(main) : null
  if (mainIncarnation === record.replacementIncarnation) {
    if (record.phase === RestorePhase.Prepared || exists(staged) || original !== null && !exists(original)) refuse(record, "replacement is installed but staged or original files disagree")
    return complete(home, record)
  }
  if (record.phase === RestorePhase.Installed) refuse(record, "the installed store does not hold the replacement incarnation")
  if (exists(main)) {
    // The original never moved: it must be the recorded original, and no aside copy may exist.
    if (exists(original) || record.original === null || mainIncarnation !== record.originalIncarnation) refuse(record, "main store is not the recorded original")
  } else if (original !== null) {
    if (!exists(original)) refuse(record, "the original store is missing")
    noSidecars(original)
    renameSync(original, main)
    flushPath(home)
  }
  // A kill inside replaceIncarnation can leave sidecars of the staged copy; they belong to this restore only.
  for (const path of [staged, `${staged}-wal`, `${staged}-shm`, `${staged}-journal`]) rmSync(path, { force: true })
  flushPath(home)
  removeRecord(home)
  return { outcome: "rolled-back", incarnation: record.originalIncarnation, original: null }
}

function complete(home: string, record: RestoreRecord): RestoreResult {
  const found = inspectStore(join(home, DATABASE))
  if (found.incarnation !== record.replacementIncarnation) throw new Error("installed store failed verification; restore record kept")
  removeRecord(home)
  return { outcome: "restored", incarnation: found.incarnation, original: record.original === null ? null : join(home, record.original) }
}

function incarnationOf(path: string): string | null {
  try { return inspectStore(path).incarnation } catch { return null }
}

function noSidecars(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const found = lstatSync(`${path}${suffix}`, { throwIfNoEntry: false })
    if (found !== undefined && !(found.isFile() && found.size === 0)) throw new Error(`refusing restore: ${path}${suffix} exists and could replay into another store`)
  }
}

function refuse(record: RestoreRecord, reason: string): never {
  throw new Error(`cannot resolve restore record (phase ${record.phase}): ${reason}; nothing was changed`)
}

/** The first write publishes without replacement; phase updates replace atomically. Both flush first. */
function writeRecord(home: string, record: RestoreRecord, create: boolean): void {
  const path = restorePath(home)
  const staging = `${path}.tmp`
  // Only an unpublished or superseded record copy can be left here; the real record is `path`.
  rmSync(staging, { force: true })
  writeFileSync(staging, canonicalJson(record), { flag: "wx", mode: 0o600, flush: true })
  if (create) {
    linkSync(staging, path)
    unlinkSync(staging)
  } else renameSync(staging, path)
  flushPath(join(home, "recovery"))
}

function removeRecord(home: string): void {
  rmSync(`${restorePath(home)}.tmp`, { force: true })
  unlinkSync(restorePath(home))
  flushPath(join(home, "recovery"))
}

function readRecord(home: string): RestoreRecord {
  const path = restorePath(home)
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) throw new Error("no interrupted restore exists")
  const text = readSmallFile(path, RECORD_LIMIT)
  let raw: unknown
  try { raw = JSON.parse(text) } catch(error) { throw new Error("restore record is not JSON; nothing was changed", { cause: error }) }
  const o = raw as { [K in keyof RestoreRecord]?: unknown } | null
  const uuid = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value)
  // File names are derived from the replacement incarnation, so the record can never name another path.
  if (typeof o !== "object" || o === null || o.v !== 1 || !Object.values(RestorePhase).includes(o.phase as RestorePhase)
    || !uuid(o.replacementIncarnation) || !(o.originalIncarnation === null || uuid(o.originalIncarnation))
    || o.staged !== `${DATABASE}.restore-${o.replacementIncarnation}`
    || !(o.original === null || o.original === `${DATABASE}.before-restore-${o.replacementIncarnation}`)
    || typeof o.source !== "object" || o.source === null || canonicalJson(o) !== text) {
    throw new Error("restore record is malformed; nothing was changed")
  }
  return o as RestoreRecord
}

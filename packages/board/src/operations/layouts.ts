import { and, asc, eq } from "drizzle-orm"

import type { BoardDatabase } from "../database.ts"
import { assertName } from "../model.ts"
import { layouts, sessionRecords } from "../schema.ts"
import { canonicalJson } from "./boundary.ts"

/** A saved-record write or read failure. It names the record and the reason, never a partial result. */
export const SavedRecordErrorCode = {
  NotFound: "NOT_FOUND",
  RevisionConflict: "REVISION_CONFLICT",
  Invalid: "INVALID_RECORD",
} as const
export type SavedRecordErrorCode = (typeof SavedRecordErrorCode)[keyof typeof SavedRecordErrorCode]

export class SavedRecordError extends Error {
  readonly code: SavedRecordErrorCode

  constructor(code: SavedRecordErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = "SavedRecordError"
    this.code = code
  }
}

export interface SavedLayout {
  name: string
  version: 1
  revision: number
  /** Exact JSONC bytes as saved or imported. Never normalized. */
  content: string
  /** Canonical parsed layout JSON. */
  data: string
  /** Session the layout was saved from, when known. */
  sourceSession?: string
  createdAt: string
  updatedAt: string
}

export interface SavedSessionRecord {
  session: string
  version: 1
  revision: number
  /** Exact source bytes as saved or imported. */
  content: string
  /** Canonical parsed record JSON. */
  data: string
  createdAt: string
  updatedAt: string
}

export interface SavedContent {
  version: number
  content: string
  data: string
  /** Update only at this revision. Omitted means create only. */
  expectedRevision?: number
}

export interface SavedLayoutInput extends SavedContent {
  sourceSession?: string
}

type LayoutRow = typeof layouts.$inferSelect
type SessionRecordRow = typeof sessionRecords.$inferSelect

/**
 * Saved tmux layouts and session records. One operation, one file: this owns both record kinds because
 * they share validation, revision and exact-source rules. No tmux, environment or UI imports.
 */
export class LayoutOperations {
  private readonly db: BoardDatabase

  constructor(db: BoardDatabase) {
    this.db = db
  }

  listLayouts(): SavedLayout[] {
    return this.db.read((tx) => tx.select().from(layouts).orderBy(asc(layouts.name)).all().map(layoutOf))
  }

  readLayout(name: string): SavedLayout | undefined {
    const row = this.db.read((tx) => tx.select().from(layouts).where(eq(layouts.name, name)).get())
    return row === undefined ? undefined : layoutOf(row)
  }

  putLayout(name: string, input: SavedLayoutInput, now = new Date().toISOString()): SavedLayout {
    checkKey(name, "layout name")
    checkContent(input)
    if (input.sourceSession !== undefined) checkKey(input.sourceSession, "source session")
    return this.db.write((tx) => {
      const existing = tx.select().from(layouts).where(eq(layouts.name, name)).get()
      if (existing === undefined) {
        if (input.expectedRevision !== undefined) conflict("layout", name, "does not exist")
        const row: LayoutRow = { name, version: 1, revision: 1, content: input.content, data: input.data,
          sourceSession: input.sourceSession ?? null, createdAt: now, updatedAt: now }
        tx.insert(layouts).values(row).run()
        return { value: layoutOf(row), changed: true }
      }
      checkUpdate(name, input.expectedRevision, existing.revision)
      const row: LayoutRow = { ...existing, revision: existing.revision + 1, content: input.content, data: input.data,
        sourceSession: input.sourceSession ?? null, updatedAt: now }
      tx.update(layouts).set(row).where(and(eq(layouts.name, name), eq(layouts.revision, existing.revision))).run()
      return { value: layoutOf(row), changed: true }
    })
  }

  listSessionRecords(): SavedSessionRecord[] {
    return this.db.read((tx) => tx.select().from(sessionRecords).orderBy(asc(sessionRecords.session)).all().map(recordOf))
  }

  readSessionRecord(session: string): SavedSessionRecord | undefined {
    const row = this.db.read((tx) => tx.select().from(sessionRecords).where(eq(sessionRecords.session, session)).get())
    return row === undefined ? undefined : recordOf(row)
  }

  putSessionRecord(session: string, input: SavedContent, now = new Date().toISOString()): SavedSessionRecord {
    checkKey(session, "session name")
    checkContent(input)
    return this.db.write((tx) => {
      const existing = tx.select().from(sessionRecords).where(eq(sessionRecords.session, session)).get()
      if (existing === undefined) {
        if (input.expectedRevision !== undefined) conflict("session record", session, "does not exist")
        const row: SessionRecordRow = { session, version: 1, revision: 1, content: input.content, data: input.data,
          createdAt: now, updatedAt: now }
        tx.insert(sessionRecords).values(row).run()
        return { value: recordOf(row), changed: true }
      }
      checkUpdate(session, input.expectedRevision, existing.revision)
      const row: SessionRecordRow = { ...existing, revision: existing.revision + 1, content: input.content, data: input.data,
        updatedAt: now }
      tx.update(sessionRecords).set(row).where(and(eq(sessionRecords.session, session), eq(sessionRecords.revision, existing.revision))).run()
      return { value: recordOf(row), changed: true }
    })
  }
}

function layoutOf(row: LayoutRow): SavedLayout {
  return { name: row.name, version: 1, revision: row.revision, content: row.content, data: row.data,
    ...(row.sourceSession === null ? {} : { sourceSession: row.sourceSession }), createdAt: row.createdAt, updatedAt: row.updatedAt }
}

function recordOf(row: SessionRecordRow): SavedSessionRecord {
  return { session: row.session, version: 1, revision: row.revision, content: row.content, data: row.data,
    createdAt: row.createdAt, updatedAt: row.updatedAt }
}

function checkKey(value: string, label: string): void {
  try {
    assertName(value, label)
  } catch(error) {
    throw new SavedRecordError(SavedRecordErrorCode.Invalid, error instanceof Error ? error.message : String(error))
  }
}

function checkContent(input: SavedContent): void {
  if (input.version !== 1) throw new SavedRecordError(SavedRecordErrorCode.Invalid, "version must be 1")
  if (input.content === "") throw new SavedRecordError(SavedRecordErrorCode.Invalid, "content must not be empty")
  let parsed: unknown
  try {
    parsed = JSON.parse(input.data)
  } catch {
    throw new SavedRecordError(SavedRecordErrorCode.Invalid, "data is not JSON")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SavedRecordError(SavedRecordErrorCode.Invalid, "data must be a JSON object")
  }
  if (canonicalJson(parsed) !== input.data) throw new SavedRecordError(SavedRecordErrorCode.Invalid, "data is not canonical JSON")
  const revision = input.expectedRevision
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new SavedRecordError(SavedRecordErrorCode.Invalid, "expectedRevision must be a positive integer")
  }
}

function checkUpdate(key: string, expected: number | undefined, current: number): void {
  if (expected === undefined) conflict("record", key, `revision ${String(current)} exists; read it before writing`)
  if (expected !== current) conflict("record", key, `expected revision ${String(expected)}, found ${String(current)}`)
}

function conflict(kind: string, key: string, reason: string): never {
  throw new SavedRecordError(SavedRecordErrorCode.RevisionConflict, `${kind} ${key}: ${reason}`)
}

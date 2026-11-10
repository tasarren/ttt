import { and, asc, eq } from "drizzle-orm"

import type { BoardDatabase } from "../database.ts"
import { assertName } from "../model.ts"
import { layouts, sessionRecords } from "../schema.ts"
import { OperationCode, array, canonicalJson, choice, fail, parseObject, sequence, stamp, text, uuid } from "./boundary.ts"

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

export const RecordsOperation = {
  LayoutList: "layout.list",
  LayoutGet: "layout.get",
  LayoutPut: "layout.put",
  RecordList: "record.list",
  RecordGet: "record.get",
  RecordPut: "record.put",
} as const
export type RecordsOperation = (typeof RecordsOperation)[keyof typeof RecordsOperation]

type PutFields = { version: number; content: string; data: string; expectedRevision?: number }
/** One application call for saved records. It carries no caller or request-replay identity. */
export type RecordsRequestV1 =
  | { v: 1; recordsVersion: 1; callId: string; op: "layout.list"; input: Record<string, never> }
  | { v: 1; recordsVersion: 1; callId: string; op: "layout.get"; input: { name: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: "layout.put"; input: PutFields & { name: string; sourceSession?: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: "record.list"; input: Record<string, never> }
  | { v: 1; recordsVersion: 1; callId: string; op: "record.get"; input: { session: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: "record.put"; input: PutFields & { session: string } }

/** Validate a records request frame. Absent fields, unknown fields and wrong types refuse as invalid requests. */
export function parseRecordsRequest(value: unknown): RecordsRequestV1 {
  const o = parseObject(value, ["v", "recordsVersion", "callId", "op", "input"])
  if (o["v"] !== 1 || o["recordsVersion"] !== 1) fail(OperationCode.UnsupportedVersion)
  const callId = uuid(o["callId"])
  const op = choice(o["op"], Object.values(RecordsOperation))
  const input = o["input"]
  switch (op) {
    case RecordsOperation.LayoutList:
    case RecordsOperation.RecordList: {
      parseObject(input, [])
      return { v: 1, recordsVersion: 1, callId, op, input: {} }
    }
    case RecordsOperation.LayoutGet: {
      const i = parseObject(input, ["name"])
      return { v: 1, recordsVersion: 1, callId, op, input: { name: text(i["name"]) } }
    }
    case RecordsOperation.RecordGet: {
      const i = parseObject(input, ["session"])
      return { v: 1, recordsVersion: 1, callId, op, input: { session: text(i["session"]) } }
    }
    case RecordsOperation.LayoutPut: {
      const i = allowObject(input, ["name", "version", "content", "data"], ["sourceSession", "expectedRevision"])
      const put = putFields(i)
      const sourceSession = i["sourceSession"]
      if (sourceSession !== undefined && typeof sourceSession !== "string") fail(OperationCode.InvalidRequest)
      return { v: 1, recordsVersion: 1, callId, op, input: { name: text(i["name"]), ...put,
        ...(sourceSession === undefined ? {} : { sourceSession }) } }
    }
    case RecordsOperation.RecordPut: {
      const i = allowObject(input, ["session", "version", "content", "data"], ["expectedRevision"])
      return { v: 1, recordsVersion: 1, callId, op, input: { session: text(i["session"]), ...putFields(i) } }
    }
  }
}

function allowObject(value: unknown, required: readonly string[], optional: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(OperationCode.InvalidRequest)
  const object = value as Record<string, unknown>
  if (Object.keys(object).some((key) => !required.includes(key) && !optional.includes(key))) fail(OperationCode.UnknownField)
  if (required.some((key) => !Object.hasOwn(object, key))) fail(OperationCode.InvalidRequest)
  return object
}

function putFields(input: Record<string, unknown>): PutFields {
  const version = sequence(input["version"])
  if (version !== 1) fail(OperationCode.InvalidRequest)
  const expectedRevision = input["expectedRevision"]
  return { version, content: text(input["content"]), data: text(input["data"]),
    ...(expectedRevision === undefined ? {} : { expectedRevision: sequence(expectedRevision, 1) }) }
}

/** Run one validated records request. Every refusal is `SavedRecordError` or `OperationError`. */
export function recordsResult(records: LayoutOperations, request: RecordsRequestV1): unknown {
  switch (request.op) {
    case RecordsOperation.LayoutList: return { layouts: records.listLayouts() }
    case RecordsOperation.LayoutGet: {
      const layout = records.readLayout(request.input.name)
      if (layout === undefined) throw new SavedRecordError(SavedRecordErrorCode.NotFound, `layout ${request.input.name}`)
      return { layout }
    }
    case RecordsOperation.LayoutPut: return { layout: records.putLayout(request.input.name, request.input) }
    case RecordsOperation.RecordList: return { records: records.listSessionRecords() }
    case RecordsOperation.RecordGet: {
      const record = records.readSessionRecord(request.input.session)
      if (record === undefined) throw new SavedRecordError(SavedRecordErrorCode.NotFound, `session record ${request.input.session}`)
      return { record }
    }
    case RecordsOperation.RecordPut: return { record: records.putSessionRecord(request.input.session, request.input) }
  }
}

/** Validate a records result frame against the operation that asked for it. */
export function decodeRecordsResult(op: RecordsOperation, value: unknown): unknown {
  switch (op) {
    case RecordsOperation.LayoutList: {
      const o = parseObject(value, ["layouts"])
      return { layouts: array(o["layouts"], savedLayout) }
    }
    case RecordsOperation.LayoutGet:
    case RecordsOperation.LayoutPut: return { layout: savedLayout((parseObject(value, ["layout"]))["layout"]) }
    case RecordsOperation.RecordList: {
      const o = parseObject(value, ["records"])
      return { records: array(o["records"], savedSessionRecord) }
    }
    case RecordsOperation.RecordGet:
    case RecordsOperation.RecordPut: return { record: savedSessionRecord((parseObject(value, ["record"]))["record"]) }
  }
}

const LAYOUT_FIELDS = ["name", "version", "revision", "content", "data", "sourceSession", "createdAt", "updatedAt"] as const
function savedLayout(value: unknown): SavedLayout {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(OperationCode.InvalidRequest)
  const o = value as Record<string, unknown>
  if (Object.keys(o).some((key) => !LAYOUT_FIELDS.includes(key as (typeof LAYOUT_FIELDS)[number]))
    || ["name", "version", "revision", "content", "data", "createdAt", "updatedAt"].some((key) => !Object.hasOwn(o, key))) fail(OperationCode.InvalidRequest)
  if (o["version"] !== 1) fail(OperationCode.InvalidRequest)
  return { name: text(o["name"]), version: 1, revision: sequence(o["revision"], 1),
    content: text(o["content"]), data: text(o["data"]),
    ...(o["sourceSession"] === undefined ? {} : { sourceSession: text(o["sourceSession"]) }),
    createdAt: stamp(o["createdAt"]), updatedAt: stamp(o["updatedAt"]) }
}

function savedSessionRecord(value: unknown): SavedSessionRecord {
  const o = parseObject(value, ["session", "version", "revision", "content", "data", "createdAt", "updatedAt"])
  if (o["version"] !== 1) fail(OperationCode.InvalidRequest)
  return { session: text(o["session"]), version: 1, revision: sequence(o["revision"], 1),
    content: text(o["content"]), data: text(o["data"]), createdAt: stamp(o["createdAt"]), updatedAt: stamp(o["updatedAt"]) }
}

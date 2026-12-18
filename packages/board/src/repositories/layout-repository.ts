import { and, asc, eq } from "drizzle-orm"
import { z } from "zod"

import { OperationCode, RecordsOp, SavedRecordError, SavedRecordErrorCode, assertName, canonicalJson } from "@ttt/core"
import type { SavedContent, SavedLayout, SavedLayoutInput, SavedSessionRecord } from "@ttt/core"
import { fail, isoStampSchema, layouts, parseWithOperationError, safeIntSchema, sessionRecords, uuidSchema, wellFormedTextSchema } from "@ttt/engine"
import type { BoardDatabase } from "@ttt/engine"

const RecordsOpSchema = z.enum(RecordsOp)

type LayoutRow = typeof layouts.$inferSelect
type SessionRecordRow = typeof sessionRecords.$inferSelect

/**
 * Saved tmux layouts and session records. One operation, one file: this owns both record kinds because
 * they share validation, revision and exact-source rules. No tmux, environment or UI imports.
 */
export class LayoutRepository {
  private readonly db: BoardDatabase

  constructor(db: BoardDatabase) {
    this.db = db
  }

  /** Validate a records request frame. Absent fields, unknown fields and wrong types refuse as invalid requests. */
  static parseRequest(value: unknown): RecordsRequestV1 {
    return parseRecordsRequest(value)
  }

  /** Validate a records result frame against the operation that asked for it. */
  static decodeResult(op: RecordsOp, value: unknown): unknown {
    return decodeRecordsResult(op, value)
  }

  /** Run one validated records request. Every refusal is `SavedRecordError` or `OperationError`. */
  execute(request: RecordsRequestV1): unknown {
    switch (request.op) {
      case RecordsOp.LayoutList: return { layouts: this.listLayouts() }
      case RecordsOp.LayoutGet: {
        const layout = this.readLayout(request.input.name)
        if (layout === undefined) throw new SavedRecordError(SavedRecordErrorCode.NotFound, `layout ${request.input.name}`)
        return { layout }
      }
      case RecordsOp.LayoutPut: return { layout: this.putLayout(request.input.name, request.input) }
      case RecordsOp.RecordList: return { records: this.listSessionRecords() }
      case RecordsOp.RecordGet: {
        const record = this.readSessionRecord(request.input.session)
        if (record === undefined) throw new SavedRecordError(SavedRecordErrorCode.NotFound, `session record ${request.input.session}`)
        return { record }
      }
      case RecordsOp.RecordPut: return { record: this.putSessionRecord(request.input.session, request.input) }
    }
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

const RecordsRequestEnvelopeSchema = z.strictObject({
  v: z.unknown(),
  recordsVersion: z.unknown(),
  callId: uuidSchema,
  op: RecordsOpSchema,
  input: z.unknown(),
})

const EmptyInputSchema = z.strictObject({})

const LayoutGetInputSchema = z.strictObject({
  name: wellFormedTextSchema,
})

const RecordGetInputSchema = z.strictObject({
  session: wellFormedTextSchema,
})

const PutContentShape = {
  version: z.literal(1),
  content: wellFormedTextSchema,
  data: wellFormedTextSchema,
  expectedRevision: safeIntSchema(1).optional(),
}

const LayoutPutInputSchema = z.strictObject({
  name: wellFormedTextSchema,
  ...PutContentShape,
  sourceSession: z.string().optional(),
})

const RecordPutInputSchema = z.strictObject({
  session: wellFormedTextSchema,
  ...PutContentShape,
})

const SavedLayoutSchema = z.strictObject({
  name: wellFormedTextSchema,
  version: z.literal(1),
  revision: safeIntSchema(1),
  content: wellFormedTextSchema,
  data: wellFormedTextSchema,
  sourceSession: wellFormedTextSchema.optional(),
  createdAt: isoStampSchema,
  updatedAt: isoStampSchema,
})

const SavedSessionRecordSchema = z.strictObject({
  session: wellFormedTextSchema,
  version: z.literal(1),
  revision: safeIntSchema(1),
  content: wellFormedTextSchema,
  data: wellFormedTextSchema,
  createdAt: isoStampSchema,
  updatedAt: isoStampSchema,
})

const LayoutListResultSchema = z.strictObject({ layouts: z.array(SavedLayoutSchema) })
const LayoutSingleResultSchema = z.strictObject({ layout: SavedLayoutSchema })
const RecordListResultSchema = z.strictObject({ records: z.array(SavedSessionRecordSchema) })
const RecordSingleResultSchema = z.strictObject({ record: SavedSessionRecordSchema })

type PutFields = { version: number; content: string; data: string; expectedRevision?: number }
/** One application call for saved records. It carries no caller or request-replay identity. */
export type RecordsRequestV1 =
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.LayoutList; input: Record<string, never> }
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.LayoutGet; input: { name: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.LayoutPut; input: PutFields & { name: string; sourceSession?: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.RecordList; input: Record<string, never> }
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.RecordGet; input: { session: string } }
  | { v: 1; recordsVersion: 1; callId: string; op: typeof RecordsOp.RecordPut; input: PutFields & { session: string } }

function toSavedLayout(parsed: z.infer<typeof SavedLayoutSchema>): SavedLayout {
  return {
    name: parsed.name,
    version: parsed.version,
    revision: parsed.revision,
    content: parsed.content,
    data: parsed.data,
    ...(parsed.sourceSession === undefined ? {} : { sourceSession: parsed.sourceSession }),
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
  }
}

function parseRecordsRequest(value: unknown): RecordsRequestV1 {
  const envelope = parseWithOperationError(RecordsRequestEnvelopeSchema, value)
  if (envelope.v !== 1 || envelope.recordsVersion !== 1) {
    fail(OperationCode.UnsupportedVersion)
  }

  const { callId, op, input } = envelope
  switch (op) {
    case RecordsOp.LayoutList:
    case RecordsOp.RecordList: {
      parseWithOperationError(EmptyInputSchema, input)
      return { v: 1, recordsVersion: 1, callId, op, input: {} }
    }
    case RecordsOp.LayoutGet: {
      const parsed = parseWithOperationError(LayoutGetInputSchema, input)
      return { v: 1, recordsVersion: 1, callId, op, input: parsed }
    }
    case RecordsOp.RecordGet: {
      const parsed = parseWithOperationError(RecordGetInputSchema, input)
      return { v: 1, recordsVersion: 1, callId, op, input: parsed }
    }
    case RecordsOp.LayoutPut: {
      const parsed = parseWithOperationError(LayoutPutInputSchema, input)
      return {
        v: 1,
        recordsVersion: 1,
        callId,
        op,
        input: {
          name: parsed.name,
          version: parsed.version,
          content: parsed.content,
          data: parsed.data,
          ...(parsed.expectedRevision === undefined ? {} : { expectedRevision: parsed.expectedRevision }),
          ...(parsed.sourceSession === undefined ? {} : { sourceSession: parsed.sourceSession }),
        },
      }
    }
    case RecordsOp.RecordPut: {
      const parsed = parseWithOperationError(RecordPutInputSchema, input)
      return {
        v: 1,
        recordsVersion: 1,
        callId,
        op,
        input: {
          session: parsed.session,
          version: parsed.version,
          content: parsed.content,
          data: parsed.data,
          ...(parsed.expectedRevision === undefined ? {} : { expectedRevision: parsed.expectedRevision }),
        },
      }
    }
  }
}

function decodeRecordsResult(op: RecordsOp, value: unknown): unknown {
  switch (op) {
    case RecordsOp.LayoutList: {
      const parsed = parseWithOperationError(LayoutListResultSchema, value)
      return { layouts: parsed.layouts.map(toSavedLayout) }
    }
    case RecordsOp.LayoutGet:
    case RecordsOp.LayoutPut: {
      const parsed = parseWithOperationError(LayoutSingleResultSchema, value)
      return { layout: toSavedLayout(parsed.layout) }
    }
    case RecordsOp.RecordList: {
      return parseWithOperationError(RecordListResultSchema, value)
    }
    case RecordsOp.RecordGet:
    case RecordsOp.RecordPut: {
      return parseWithOperationError(RecordSingleResultSchema, value)
    }
  }
}

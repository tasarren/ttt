import { createHash } from "node:crypto"
import { and, eq, getTableColumns, sql } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { messageRecipients, messages, receipts, sessions, teammates, threads } from "../schema.ts"
import { CHUNK_LIMIT, FRAME_UUID, OperationCode, RESULT_LIMIT, canonicalJson, fail, sequence } from "./boundary.ts"
import type { ActorRef, BodyReferenceV1, IdentityViewV1, MessageHeaderV1, MessageViewV1, ReceiptViewV1 } from "./boundary.ts"

export function identity(tx: BoardTransaction, actor: ActorRef): IdentityViewV1 {
  const row = tx.select({ sessionId: sessions.id, teammateId: teammates.id, session: sessions.name, teammate: teammates.name })
    .from(teammates).innerJoin(sessions, eq(teammates.sessionId, sessions.id))
    .where(and(eq(teammates.id, actor.teammateId), eq(sessions.id, actor.sessionId))).get()
  if (row === undefined) fail(OperationCode.UnknownActor)
  return row
}

export function messageView(tx: BoardTransaction, id: string, options: { header: true; reference?: boolean }): MessageHeaderV1
export function messageView(tx: BoardTransaction, id: string, options?: { header?: false; reference?: boolean }): MessageViewV1
export function messageView(tx: BoardTransaction, id: string, options: { header?: boolean; reference?: boolean }): MessageViewV1 | MessageHeaderV1
export function messageView(tx: BoardTransaction, id: string, options: { header?: boolean; reference?: boolean } = {}): MessageViewV1 | MessageHeaderV1 {
  const { body: _body, sourceMeta: _sourceMeta, ...columns } = getTableColumns(messages)
  const row = tx.select(columns).from(messages).where(eq(messages.id, id)).get()
  if (row === undefined) fail(OperationCode.UnknownMessage)
  const owner = tx.select().from(threads).where(eq(threads.id, row.threadId)).get()
  const sender = tx.select().from(teammates).where(eq(teammates.id, row.senderId)).get()
  if (owner === undefined || sender === undefined) fail(OperationCode.IncompatibleResult, "missing message identity")
  const identityFloor = Buffer.byteLength(canonicalJson({ sessionId: FRAME_UUID, teammateId: FRAME_UUID, session: "", teammate: "" }))
  const audienceLimit = Math.floor(RESULT_LIMIT / identityFloor)
  const targets = tx.select({ sessionId: teammates.sessionId, teammateId: teammates.id }).from(messageRecipients)
    .innerJoin(teammates, eq(teammates.id, messageRecipients.teammateId)).where(eq(messageRecipients.messageId, id))
    .orderBy(messageRecipients.position).limit(audienceLimit + 1).all()
  if (targets.length > audienceLimit) fail(OperationCode.ResultTooLarge, "audience metadata exceeds frame bound")
  const audience = targets.map((actor) => identity(tx, actor))
  const base = {
    messageId: row.id, threadId: row.threadId, creatorSessionId: owner.creatorSessionId,
    sender: identity(tx, { sessionId: sender.sessionId, teammateId: sender.id }), recipients: audience,
    timestamp: row.createdAt, kind: row.kind as MessageViewV1["kind"], priority: row.priority as MessageViewV1["priority"],
    replyExpected: row.replyExpected, inReplyTo: row.inReplyTo, subject: row.subject, replaceKey: row.replaceKey, expiresAt: row.expiresAt,
    ref: owner.ref === null || row.threadSeq === null ? null : `${owner.ref}.${String(row.threadSeq)}`, threadRef: owner.ref, threadName: owner.subject,
  }
  if (options.header) {
    const prefix = tx.get<{ bytes: Uint8Array }>(sql`select substr(cast(body as blob), 1, 4096) as bytes from messages where id = ${id}`)
    if (prefix === undefined) fail(OperationCode.UnknownMessage)
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(prefix.bytes, { stream: row.bodyBytes > 4096 })
    const lines = decoded.split(/\r?\n/)
    const first = lines.findIndex((line) => line.trim() !== "")
    const line = first < 0 ? "" : lines[first]!.trim()
    const scalars = Array.from(line)
    return { ...base, preview: scalars.slice(0, 120).join(""), previewTruncated: scalars.length > 120 || row.bodyBytes > 4096 && (first < 0 || first === lines.length - 1) }
  }
  const reference: BodyReferenceV1 = { kind: "reference", messageId: row.id, bytes: sequence(row.bodyBytes), sha256: row.bodySha256 }
  if (options.reference || row.bodyBytes > RESULT_LIMIT) return { ...base, body: reference }
  const body = tx.select({ body: messages.body }).from(messages).where(eq(messages.id, id)).get()
  if (body === undefined) fail(OperationCode.UnknownMessage)
  return { ...base, body: { kind: "inline", text: body.body } }
}

export function receiptView(tx: BoardTransaction, messageId: string, recipientId: string): ReceiptViewV1 | null {
  const row = tx.select().from(receipts).where(and(eq(receipts.messageId, messageId), eq(receipts.recipientId, recipientId))).get()
  if (row === undefined) return null
  const audit = (session: string | null, window: string | null): { session: string; window: string } | null => {
    if (session === null && window === null) return null
    if (session === null || window === null) fail(OperationCode.IncompatibleResult, "incomplete audit")
    return { session, window }
  }
  return {
    messageId, recipientId, seq: row.mailboxSeq, state: row.state as ReceiptViewV1["state"], enqueuedAt: row.enqueuedAt,
    notifiedAt: row.notifiedAt, readAt: row.readAt, readBy: audit(row.readBySession, row.readByWindow),
    ackedAt: row.ackedAt, ackedBy: audit(row.ackedBySession, row.ackedByWindow), ackNote: row.ackNote,
    cancelledAt: row.cancelledAt, cancelledBy: audit(row.cancelledBySession, row.cancelledByWindow),
    supersededAt: row.supersededAt, supersededBy: row.supersededBy,
  }
}

export function bodyReferences(value: unknown): BodyReferenceV1[] {
  const found: BodyReferenceV1[] = []
  const visit = (item: unknown): void => {
    if (typeof item !== "object" || item === null) return
    if (Array.isArray(item)) { for (const child of item) visit(child); return }
    const object = item as Record<string, unknown>
    if (object["kind"] === "reference" && typeof object["messageId"] === "string" && typeof object["bytes"] === "number" && typeof object["sha256"] === "string") {
      found.push({ kind: "reference", messageId: object["messageId"], bytes: object["bytes"], sha256: object["sha256"] })
    } else for (const child of Object.values(object)) visit(child)
  }
  visit(value)
  return found
}

/** Reserve all response-only fields at their maximum encoding before any domain effects commit. */
export function fitsResult(result: unknown, incarnation: string, requestId: string | null, bulk = false): boolean {
  const references = bodyReferences(result)
  const header = { v: 1, callId: FRAME_UUID, requestId, incarnation, outcome: "committed" }
  const fits = (frame: unknown): boolean => Buffer.byteLength(canonicalJson(frame)) + 1 <= RESULT_LIMIT
  if (references.length === 0) return fits({ ...header, kind: "result", result, nextRequestId: bulk ? FRAME_UUID : null })
  const stream = { v: 1, callId: FRAME_UUID, requestId, incarnation, streamId: FRAME_UUID, metadataSha256: "0".repeat(64) }
  return fits({ ...stream, outcome: "committed", kind: "result-start", result })
    && fits({ ...stream, kind: "result-end", bodies: references.map(({ messageId, bytes, sha256 }) => ({ messageId, bytes, sha256 })) })
}

export function fitResult(result: unknown, incarnation: string, requestId: string | null, bulk = false): void {
  if (!fitsResult(result, incarnation, requestId, bulk)) fail(OperationCode.ResultTooLarge)
}

export function bodySlice(tx: BoardTransaction, reference: BodyReferenceV1, offset: number, maxBytes: number): Uint8Array {
  sequence(offset, 0, reference.bytes)
  sequence(maxBytes, 1, CHUNK_LIMIT)
  const row = tx.get<{ bytes: number; actual: number; sha: string; chunk: Uint8Array }>(sql`select body_bytes as bytes, length(cast(body as blob)) as actual, body_sha256 as sha,
    substr(cast(body as blob), ${offset + 1}, ${maxBytes}) as chunk from messages where id = ${reference.messageId}`)
  if (row === undefined || row.bytes !== reference.bytes || row.actual !== reference.bytes || row.sha !== reference.sha256 || row.chunk.length !== Math.min(maxBytes, reference.bytes - offset)) fail(OperationCode.IncompatibleResult, "body descriptor mismatch")
  return row.chunk
}

/** Validate immutable content in bounded slices; no replay loads a historical body whole. */
export function verifyBody(tx: BoardTransaction, reference: BodyReferenceV1): void {
  const hash = createHash("sha256")
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let offset = 0
  do {
    const bytes = bodySlice(tx, reference, offset, CHUNK_LIMIT)
    hash.update(bytes)
    decoder.decode(bytes, { stream: true })
    offset += bytes.length
  } while (offset < reference.bytes)
  decoder.decode()
  if (hash.digest("hex") !== reference.sha256) fail(OperationCode.IncompatibleResult, "body content changed")
}

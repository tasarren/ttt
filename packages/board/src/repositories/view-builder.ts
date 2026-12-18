import { createHash } from "node:crypto"
import { and, eq, getTableColumns, sql } from "drizzle-orm"
import { CHUNK_LIMIT, FRAME_UUID, OperationCode, RESULT_LIMIT, canonicalJson } from "@ttt/core"
import type { ActorRef, BodyReferenceV1, IdentityViewV1, MessageHeaderV1, MessageViewV1, ReceiptViewV1 } from "@ttt/core"
import { fail, messageRecipients, messages, receipts, sequence, sessions, teammates, threads } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

/** Bytes of the body prefix a header preview reads. */
const PREVIEW_BYTES = 4096
const PREVIEW_CHARS = 120

type MessageOptions = { header?: boolean; reference?: boolean }

/** Transaction-scoped views of stored identities, messages, receipts and message bodies. */
export class ViewBuilder {
  private readonly tx: BoardTransaction

  constructor(tx: BoardTransaction) {
    this.tx = tx
  }

  identity(actor: ActorRef): IdentityViewV1 {
    const row = this.tx.select({ sessionId: sessions.id, teammateId: teammates.id, session: sessions.name, teammate: teammates.name })
      .from(teammates).innerJoin(sessions, eq(teammates.sessionId, sessions.id))
      .where(and(eq(teammates.id, actor.teammateId), eq(sessions.id, actor.sessionId))).get()
    if (row === undefined) fail(OperationCode.UnknownActor)
    return row
  }

  message(id: string, options: { header: true; reference?: boolean }): MessageHeaderV1
  message(id: string, options?: { header?: false; reference?: boolean }): MessageViewV1
  message(id: string, options: MessageOptions): MessageViewV1 | MessageHeaderV1
  message(id: string, options: MessageOptions = {}): MessageViewV1 | MessageHeaderV1 {
    const tx = this.tx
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
    const shortRef = owner.ref === null || row.threadSeq === null ? null : `${owner.ref}.${String(row.threadSeq)}`
    const base = {
      messageId: row.id,
      threadId: row.threadId,
      creatorSessionId: owner.creatorSessionId,
      sender: this.identity({ sessionId: sender.sessionId, teammateId: sender.id }),
      recipients: targets.map((target) => this.identity(target)),
      timestamp: row.createdAt,
      kind: row.kind as MessageViewV1["kind"],
      priority: row.priority as MessageViewV1["priority"],
      replyExpected: row.replyExpected,
      inReplyTo: row.inReplyTo,
      subject: row.subject,
      replaceKey: row.replaceKey,
      expiresAt: row.expiresAt,
      ref: shortRef,
      threadRef: owner.ref,
      threadName: owner.subject,
    }
    if (options.header === true) return { ...base, ...this.preview(id, row.bodyBytes) }
    const reference: BodyReferenceV1 = { kind: "reference", messageId: row.id, bytes: sequence(row.bodyBytes), sha256: row.bodySha256 }
    if (options.reference === true || row.bodyBytes > RESULT_LIMIT) return { ...base, body: reference }
    const body = tx.select({ body: messages.body }).from(messages).where(eq(messages.id, id)).get()
    if (body === undefined) fail(OperationCode.UnknownMessage)
    return { ...base, body: { kind: "inline", text: body.body } }
  }

  receipt(messageId: string, recipientId: string): ReceiptViewV1 | null {
    const row = this.tx.select().from(receipts).where(and(eq(receipts.messageId, messageId), eq(receipts.recipientId, recipientId))).get()
    if (row === undefined) return null
    const audit = (session: string | null, window: string | null): { session: string; window: string } | null => {
      if (session === null && window === null) return null
      if (session === null || window === null) fail(OperationCode.IncompatibleResult, "incomplete audit")
      return { session, window }
    }
    return {
      messageId,
      recipientId,
      seq: row.mailboxSeq,
      state: row.state as ReceiptViewV1["state"],
      enqueuedAt: row.enqueuedAt,
      notifiedAt: row.notifiedAt,
      readAt: row.readAt,
      readBy: audit(row.readBySession, row.readByWindow),
      ackedAt: row.ackedAt,
      ackedBy: audit(row.ackedBySession, row.ackedByWindow),
      ackNote: row.ackNote,
      cancelledAt: row.cancelledAt,
      cancelledBy: audit(row.cancelledBySession, row.cancelledByWindow),
      supersededAt: row.supersededAt,
      supersededBy: row.supersededBy,
    }
  }

  /** A receipt the caller just wrote or selected; its absence means the caller is not a recipient. */
  requiredReceipt(messageId: string, recipientId: string): ReceiptViewV1 {
    const found = this.receipt(messageId, recipientId)
    if (found === null) fail(OperationCode.NotRecipient)
    return found
  }

  bodySlice(reference: BodyReferenceV1, offset: number, maxBytes: number): Uint8Array {
    sequence(offset, 0, reference.bytes)
    sequence(maxBytes, 1, CHUNK_LIMIT)
    const row = this.tx
      .select({
        bytes: messages.bodyBytes,
        actual: sql<number>`length(cast(${messages.body} as blob))`,
        sha: messages.bodySha256,
        chunk: sql<Uint8Array>`substr(cast(${messages.body} as blob), ${offset + 1}, ${maxBytes})`,
      })
      .from(messages)
      .where(eq(messages.id, reference.messageId))
      .get()
    if (
      row === undefined
      || row.bytes !== reference.bytes
      || row.actual !== reference.bytes
      || row.sha !== reference.sha256
      || row.chunk.length !== Math.min(maxBytes, reference.bytes - offset)
    ) {
      fail(OperationCode.IncompatibleResult, "body descriptor mismatch")
    }
    return row.chunk
  }

  /** Validate immutable content in bounded slices; no replay loads a historical body whole. */
  verifyBody(reference: BodyReferenceV1): void {
    const hash = createHash("sha256")
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let offset = 0
    do {
      const bytes = this.bodySlice(reference, offset, CHUNK_LIMIT)
      hash.update(bytes)
      decoder.decode(bytes, { stream: true })
      offset += bytes.length
    } while (offset < reference.bytes)
    decoder.decode()
    if (hash.digest("hex") !== reference.sha256) fail(OperationCode.IncompatibleResult, "body content changed")
  }

  /** The first non-blank line of the body prefix, at most 120 characters. */
  private preview(id: string, bodyBytes: number): { preview: string; previewTruncated: boolean } {
    const prefix = this.tx
      .select({ bytes: sql<Uint8Array>`substr(cast(${messages.body} as blob), 1, ${PREVIEW_BYTES})` })
      .from(messages)
      .where(eq(messages.id, id))
      .get()
    if (prefix === undefined) fail(OperationCode.UnknownMessage)
    const longBody = bodyBytes > PREVIEW_BYTES
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(prefix.bytes, { stream: longBody })
    const lines = decoded.split(/\r?\n/)
    const first = lines.findIndex((line) => line.trim() !== "")
    const line = first < 0 ? "" : lines[first]!.trim()
    const characters = Array.from(line)
    const cutInsidePrefix = longBody && (first < 0 || first === lines.length - 1)
    return { preview: characters.slice(0, PREVIEW_CHARS).join(""), previewTruncated: characters.length > PREVIEW_CHARS || cutInsidePrefix }
  }
}

import { and, asc, count, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

import { OperationCode, QueryOp, RESULT_LIMIT, ReceiptState } from "@ttt/core"
import type {
  IdentityViewV1,
  MessageHeaderV1,
  MessageViewV1,
  ObservedResultV1,
  PageKeyV1,
  QueryV1,
  ReceiptViewV1,
} from "@ttt/core"
import {
  choice,
  fail,
  messageId,
  messageRecipients,
  messages,
  receipts,
  sequence,
  stamp,
  teammates,
  threads,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ResultCodec } from "../mailbox/result-codec.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { ThreadRepository } from "./thread-repository.ts"
import { ViewBuilder } from "./view-builder.ts"

const codec = new ResultCodec()
type PeekItem = { message: MessageViewV1 | MessageHeaderV1; receipt: ReceiptViewV1 }
type StatusItem = { position: number; recipient: IdentityViewV1; receipt: ReceiptViewV1 | null }
type OrderedMessage = { id: string; createdAt: string; seq: number; bodyBytes: number }

/** Read-only mailbox queries: `peek`, `inbox`, `status`, and `thread`. */
export class MailboxQueries {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  peek(query: Extract<QueryV1, { op: typeof QueryOp.Peek }>, now: string): ObservedResultV1 {
    const input = query.input
    const actor = this.views.identity(input.actor)
    if (input.from !== null) this.views.identity(input.from)

    const eligibleCondition = NoticeRepository.eligibleReceipt(actor.teammateId, now)
    const filterConditions: SQL[] = [eligibleCondition]
    if (input.from !== null) filterConditions.push(eq(messages.senderId, input.from.teammateId))
    if (input.only !== null) filterConditions.push(input.only.length === 0 ? sql`0` : inArray(messages.id, input.only))
    const selectionWhere = and(...filterConditions)!

    if (input.after !== null) {
      const cursorRow = this.tx
        .select({
          createdAt: messages.createdAt,
          mailboxSeq: receipts.mailboxSeq,
          senderId: messages.senderId,
        })
        .from(receipts)
        .innerJoin(messages, eq(messages.id, receipts.messageId))
        .where(and(eq(receipts.recipientId, actor.teammateId), eq(messages.id, input.after.messageId)))
        .get()
      if (
        cursorRow === undefined
        || cursorRow.createdAt !== input.after.timestamp
        || (cursorRow.mailboxSeq ?? 0) !== input.after.seq
        || (input.from !== null && cursorRow.senderId !== input.from.teammateId)
        || (input.only !== null && !input.only.includes(input.after.messageId))
      ) {
        fail(OperationCode.InvalidRequest, "cursor does not match mailbox selection")
      }
    }

    const traversalFilter = this.afterKeyFilter(input.after, input.latest, true)
    const pageWhere = traversalFilter === undefined ? selectionWhere : and(selectionWhere, traversalFilter)!

    const unread = sequence(
      this.tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(eligibleCondition).get()?.total ?? 0,
    )
    const matching = sequence(
      this.tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(selectionWhere).get()?.total ?? 0,
    )
    const total = sequence(
      this.tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(pageWhere).get()?.total ?? 0,
    )
    const cancelledRow = this.tx
      .select({ total: count() })
      .from(receipts)
      .where(and(eq(receipts.recipientId, actor.teammateId), eq(receipts.state, ReceiptState.Cancelled)))
      .get()
    const cancelled = sequence(cancelledRow?.total ?? 0)

    const orderDir = input.latest ? desc : asc
    const seqExpr = sql<number>`coalesce(${receipts.mailboxSeq}, 0)`
    const rows: OrderedMessage[] = this.tx
      .select({
        id: messages.id,
        createdAt: messages.createdAt,
        mailboxSeq: receipts.mailboxSeq,
        bodyBytes: messages.bodyBytes,
      })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(pageWhere)
      .orderBy(orderDir(messages.createdAt), orderDir(seqExpr), orderDir(messages.id))
      .limit(input.max)
      .all()
      .map((row) => ({ id: row.id, createdAt: row.createdAt, seq: row.mailboxSeq ?? 0, bodyBytes: row.bodyBytes }))

    const items: PeekItem[] = []
    let last: PageKeyV1 | null = null
    const buildResult = (): ObservedResultV1 => ({
      queryVersion: 1,
      op: QueryOp.Peek,
      kind: items.some((item) => this.hasReference(item.message)) ? "body-refs" : "snapshot",
      data: {
        actor,
        items: input.latest ? items.toReversed() : [...items],
        unread,
        matching,
        remaining: total - items.length,
        cancelled,
        next: total > items.length ? last : null,
      },
    })
    for (const row of rows) {
      const receipt = this.views.receipt(row.id, actor.teammateId)
      if (receipt === null) fail(OperationCode.IncompatibleResult, "selected receipt is missing")
      const oldLast = last
      const item = { message: this.project(row, input.headersOnly), receipt }
      if (items.length > 0 && this.hasReference(item.message)) break
      items.push(item)
      last = this.keyOf(row)
      if (codec.fits(buildResult(), query.incarnation, null)) continue
      if (items.length === 1 && !input.headersOnly) {
        item.message = this.project(row, false, true)
        codec.requireFit(buildResult(), query.incarnation, null)
        continue
      }
      items.pop()
      last = oldLast
      if (items.length === 0) fail(OperationCode.ResultTooLarge)
      break
    }
    const output = buildResult()
    codec.requireFit(output, query.incarnation, null)
    return output
  }

  inbox(query: Extract<QueryV1, { op: typeof QueryOp.Inbox }>, now: string): ObservedResultV1 {
    const actor = this.views.identity(query.input.actor)
    const counts: Record<ReceiptState, number> = { unread: 0, read: 0, acked: 0, cancelled: 0, superseded: 0 }
    const groupedRows = this.tx
      .select({ state: receipts.state, total: count() })
      .from(receipts)
      .where(eq(receipts.recipientId, actor.teammateId))
      .groupBy(receipts.state)
      .all()
    for (const row of groupedRows) {
      counts[choice(row.state, Object.values(ReceiptState))] = sequence(row.total)
    }
    const eligibleUnread = sequence(
      this.tx
        .select({ total: count() })
        .from(receipts)
        .innerJoin(messages, eq(messages.id, receipts.messageId))
        .where(NoticeRepository.eligibleReceipt(actor.teammateId, now))
        .get()?.total ?? 0,
    )
    const output: ObservedResultV1 = {
      queryVersion: 1,
      op: QueryOp.Inbox,
      kind: "snapshot",
      data: { actor, counts, eligibleUnread },
    }
    codec.requireFit(output, query.incarnation, null)
    return output
  }

  status(query: Extract<QueryV1, { op: typeof QueryOp.Status }>): ObservedResultV1 {
    const targetMessageId = new ThreadRepository(this.tx).storedId(query.input.messageId) ?? fail(OperationCode.UnknownMessage)
    const header = this.views.message(targetMessageId, { header: true })

    if (query.input.afterPosition !== null) {
      const cursorRow = this.tx
        .select({ position: messageRecipients.position })
        .from(messageRecipients)
        .where(and(
          eq(messageRecipients.messageId, targetMessageId),
          eq(messageRecipients.position, query.input.afterPosition),
        ))
        .get()
      if (cursorRow === undefined) {
        fail(OperationCode.InvalidRequest, "cursor does not match message audience")
      }
    }

    const audienceWhere = query.input.afterPosition === null
      ? eq(messageRecipients.messageId, targetMessageId)
      : and(eq(messageRecipients.messageId, targetMessageId), gt(messageRecipients.position, query.input.afterPosition))!

    const total = sequence(
      this.tx.select({ total: count() }).from(messageRecipients).where(audienceWhere).get()?.total ?? 0,
    )
    const recipientRows = this.tx
      .select({
        position: messageRecipients.position,
        teammateId: messageRecipients.teammateId,
        sessionId: teammates.sessionId,
      })
      .from(messageRecipients)
      .innerJoin(teammates, eq(teammates.id, messageRecipients.teammateId))
      .where(audienceWhere)
      .orderBy(asc(messageRecipients.position))
      .limit(query.input.max)
      .all()

    const statusReceipts: StatusItem[] = []
    const buildResult = (): ObservedResultV1 => ({
      queryVersion: 1,
      op: QueryOp.Status,
      kind: "snapshot",
      data: {
        message: header,
        receipts: [...statusReceipts],
        remaining: total - statusReceipts.length,
        nextPosition: total > statusReceipts.length ? statusReceipts.at(-1)?.position ?? null : null,
      },
    })
    for (const row of recipientRows) {
      statusReceipts.push({
        position: sequence(row.position),
        recipient: this.views.identity({ sessionId: row.sessionId, teammateId: row.teammateId }),
        receipt: this.views.receipt(targetMessageId, row.teammateId),
      })
      if (codec.fits(buildResult(), query.incarnation, null)) continue
      statusReceipts.pop()
      if (statusReceipts.length === 0) fail(OperationCode.ResultTooLarge)
      break
    }
    const output = buildResult()
    codec.requireFit(output, query.incarnation, null)
    return output
  }

  thread(query: Extract<QueryV1, { op: typeof QueryOp.Thread }>): ObservedResultV1 {
    const input = query.input
    const threadsRepo = new ThreadRepository(this.tx)
    const targetId = threadsRepo.storedId(input.messageId)
    if (targetId === null) fail(OperationCode.UnknownMessage)

    const messageRow = this.tx.select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, targetId)).get()
    const resolvedThreadId = messageRow?.threadId ?? targetId
    const rootThread = this.tx.select({ id: threads.id }).from(threads).where(eq(threads.id, resolvedThreadId)).get()
    if (rootThread === undefined) fail(OperationCode.UnknownMessage)

    const summary = threadsRepo.read(rootThread.id)
    if (input.after !== null) {
      const cursorRow = this.tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.id, input.after.messageId),
          eq(messages.threadId, rootThread.id),
          eq(messages.createdAt, input.after.timestamp),
        ))
        .get()
      if (cursorRow === undefined) {
        fail(OperationCode.InvalidRequest, "cursor does not match thread")
      }
    }

    const cursorFilter = this.afterKeyFilter(input.after, false, false)
    const threadWhere = cursorFilter === undefined
      ? eq(messages.threadId, rootThread.id)
      : and(eq(messages.threadId, rootThread.id), cursorFilter)!

    const total = sequence(
      this.tx.select({ total: count() }).from(messages).where(threadWhere).get()?.total ?? 0,
    )
    const rows: OrderedMessage[] = this.tx
      .select({
        id: messages.id,
        createdAt: messages.createdAt,
        bodyBytes: messages.bodyBytes,
      })
      .from(messages)
      .where(threadWhere)
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .limit(input.max)
      .all()
      .map((row) => ({ id: row.id, createdAt: row.createdAt, seq: 0, bodyBytes: row.bodyBytes }))

    const threadMessages: (MessageViewV1 | MessageHeaderV1)[] = []
    let last: PageKeyV1 | null = null
    const buildResult = (): ObservedResultV1 => ({
      queryVersion: 1,
      op: QueryOp.Thread,
      kind: threadMessages.some((item) => this.hasReference(item)) ? "body-refs" : "snapshot",
      data: {
        ...summary,
        messages: [...threadMessages],
        remaining: total - threadMessages.length,
        next: total > threadMessages.length ? last : null,
      },
    })
    for (const row of rows) {
      const oldLast = last
      const item = this.project(row, input.headersOnly)
      if (threadMessages.length > 0 && this.hasReference(item)) break
      threadMessages.push(item)
      last = this.keyOf(row)
      if (codec.fits(buildResult(), query.incarnation, null)) continue
      if (threadMessages.length === 1 && !input.headersOnly) {
        threadMessages[0] = this.project(row, false, true)
        codec.requireFit(buildResult(), query.incarnation, null)
        continue
      }
      threadMessages.pop()
      last = oldLast
      if (threadMessages.length === 0) fail(OperationCode.ResultTooLarge)
      break
    }
    const output = buildResult()
    codec.requireFit(output, query.incarnation, null)
    return output
  }

  private keyOf(row: OrderedMessage): PageKeyV1 {
    return { timestamp: stamp(row.createdAt), seq: sequence(row.seq, Number.MIN_SAFE_INTEGER), messageId: messageId(row.id) }
  }

  private afterKeyFilter(cursor: PageKeyV1 | null, latest: boolean, useReceiptSeq: boolean): SQL | undefined {
    if (cursor === null) return undefined
    const compare = latest ? lt : gt
    if (!useReceiptSeq) {
      return or(
        compare(messages.createdAt, cursor.timestamp),
        and(eq(messages.createdAt, cursor.timestamp), compare(messages.id, cursor.messageId)),
      )
    }
    const seqExpr = sql<number>`coalesce(${receipts.mailboxSeq}, 0)`
    return or(
      compare(messages.createdAt, cursor.timestamp),
      and(eq(messages.createdAt, cursor.timestamp), compare(seqExpr, cursor.seq)),
      and(eq(messages.createdAt, cursor.timestamp), eq(seqExpr, cursor.seq), compare(messages.id, cursor.messageId)),
    )
  }

  private project(row: OrderedMessage, headersOnly: boolean, reference = false): MessageViewV1 | MessageHeaderV1 {
    return headersOnly
      ? this.views.message(row.id, { header: true })
      : this.views.message(row.id, { reference: reference || row.bodyBytes > RESULT_LIMIT })
  }

  private hasReference(item: MessageViewV1 | MessageHeaderV1): boolean {
    return "body" in item && item.body.kind === "reference"
  }
}

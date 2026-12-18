import { and, asc, eq, isNull, lte, ne, or } from "drizzle-orm"

import { BULK_LIMIT, MessagePriority } from "@ttt/core"
import type { ActorRef, IdentityViewV1 } from "@ttt/core"
import { messages, receipts, runtimeBindings, teammates, threads } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { NoticeRepository } from "./notice-repository.ts"
import { ViewBuilder } from "./view-builder.ts"

/** `messageId`: the short ID (`T20261217-4.3`) when the message has one, else the stored ID. */
export type WakeWarning = { messageId: string; recipient: IdentityViewV1 }
export type WakeWarningsInput = { actor: ActorRef; warnSeconds: number; bindingId: string | null; maxBytes: number | null }

/** REQ-39 sender warnings: unread mail that no route or paste woke in time. */
export class WarningRepository {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  /** The one REQ-39 line for `warning`; a recipient in another session is named SESSION:NAME. */
  static line(actor: ActorRef, { messageId, recipient }: WakeWarning): string {
    const name = recipient.sessionId === actor.sessionId ? recipient.teammate : `${recipient.session}:${recipient.teammate}`
    return `ttt: could not wake ${name} for ${messageId}; it waits for ${name}'s next prompt\n`
  }

  /**
   * The actor's unread messages that no route or paste woke within `warnSeconds`. FYI mail never wakes by itself,
   * so it never warns. Marks each receipt's `wake_warned_at` in the same transaction, so a message and recipient
   * appear in one result only. Only the leading lines that fit `maxBytes` are marked; the rest wait for a later
   * call. A `bindingId` that is no longer the actor's active binding (a replaced chat or pane) marks nothing.
   */
  take({ actor, warnSeconds, bindingId, maxBytes }: WakeWarningsInput, now: string): WakeWarning[] {
    const tx = this.tx
    if (bindingId !== null) {
      const activeBinding = tx
        .select({ id: runtimeBindings.id })
        .from(runtimeBindings)
        .where(and(
          eq(runtimeBindings.id, bindingId),
          eq(runtimeBindings.teammateId, actor.teammateId),
          eq(runtimeBindings.active, true),
        ))
        .get()
      if (activeBinding === undefined) return []
    }

    const cutoff = new Date(Date.parse(now) - warnSeconds * 1000).toISOString()
    const warningRows = tx
      .select({
        messageId: receipts.messageId,
        threadRef: threads.ref,
        threadSeq: messages.threadSeq,
        recipientId: receipts.recipientId,
        sessionId: teammates.sessionId,
      })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .innerJoin(threads, eq(threads.id, messages.threadId))
      .innerJoin(teammates, eq(teammates.id, receipts.recipientId))
      .where(and(
        eq(messages.senderId, actor.teammateId),
        NoticeRepository.eligibleReceipt(null, now),
        ne(receipts.recipientId, actor.teammateId),
        isNull(receipts.notifiedAt),
        isNull(receipts.wakeWarnedAt),
        lte(receipts.enqueuedAt, cutoff),
        or(eq(messages.replyExpected, true), eq(messages.priority, MessagePriority.Urgent)),
      ))
      .orderBy(asc(messages.storeSeq), asc(teammates.nameKey))
      .limit(BULK_LIMIT)
      .all()

    const shown: WakeWarning[] = []
    let bytes = 0
    for (const row of warningRows) {
      const shortRef = row.threadRef !== null && row.threadSeq !== null
        ? `${row.threadRef}.${String(row.threadSeq)}`
        : null
      const warning: WakeWarning = {
        messageId: shortRef ?? row.messageId,
        recipient: this.views.identity({ sessionId: row.sessionId, teammateId: row.recipientId }),
      }
      bytes += Buffer.byteLength(WarningRepository.line(actor, warning))
      if (maxBytes !== null && bytes > maxBytes) break
      tx.update(receipts)
        .set({ wakeWarnedAt: now })
        .where(and(eq(receipts.messageId, row.messageId), eq(receipts.recipientId, row.recipientId)))
        .run()
      shown.push(warning)
    }
    return shown
  }
}

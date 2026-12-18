import { randomUUID } from "node:crypto"
import { and, asc, count, countDistinct, desc, eq, exists, gt, inArray, isNotNull, isNull, lte, min, notExists, notInArray, or, sql } from "drizzle-orm"

import {
  BULK_LIMIT,
  DELIVERY_RECIPIENT_LIMIT,
  DeliveryMode,
  MessagePriority,
  OperationCode,
  ReceiptState,
  RuntimeBindingKind,
} from "@ttt/core"
import type {
  DeliveryAttempt,
  DeliveryJob,
  DeliveryResult,
  RecheckedAttempt,
} from "@ttt/core"
import {
  deliveries,
  fail,
  messages,
  receipts,
  runtimeBindings,
  teammates,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { NoticeRepository } from "./notice-repository.ts"
import { ViewBuilder } from "./view-builder.ts"
import type { WaitContext } from "./wait-repository.ts"

const DELIVERY_REF_LIMIT = 100
const RETRY_BASE_MS = 100
const RETRY_CAP_MS = 2000

const DELIVERY_RECEIPT_JOIN = and(
  eq(receipts.messageId, deliveries.messageId),
  eq(receipts.recipientId, deliveries.recipientId),
)

const DELIVERY_PRIORITY_ORDER = [
  desc(eq(deliveries.priority, MessagePriority.Urgent)),
  asc(messages.createdAt),
  asc(messages.id),
] as const

type DeliveryOutcome = { result: DeliveryResult; changed: boolean }

/** Writer-owned delivery batching, claim/recheck/finish state machine, and expiry settlement. */
export class DeliveryRepository {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder
  private readonly notices: NoticeRepository

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
    this.notices = new NoticeRepository(tx)
  }

  /**
   * The batch a new normal receipt joins: the recipient's earliest pending normal batch, else `nowMs`.
   * Callers capture it before a replacement supersedes the older receipt.
   */
  deliveryBatch(recipientId: string, nowMs: number): number {
    const row = this.tx
      .select({ earliestBatchMs: min(deliveries.batchMs) })
      .from(deliveries)
      .innerJoin(receipts, DELIVERY_RECEIPT_JOIN)
      .where(and(
        eq(deliveries.recipientId, recipientId),
        eq(deliveries.priority, MessagePriority.Normal),
        eq(receipts.state, ReceiptState.Unread),
      ))
      .get()
    return row?.earliestBatchMs ?? nowMs
  }

  /**
   * Writer-owned active-delivery work (FND-150). Original batch times never change; retries only move
   * `retry_ms`. Completion matches the exact token and current binding, so a late or replaced attempt
   * cannot clear newer work.
   */
  delivery(job: DeliveryJob, context: WaitContext): DeliveryOutcome {
    const nowMs = context.clock.wallMs
    const now = new Date(nowMs).toISOString()
    switch (job.op) {
      case "reset": return this.reset()
      case "recheck": return this.recheck(job, context, now)
      case "finish": return this.finish(job, now, nowMs)
      case "release": return this.release(job)
      case "claim": return this.claim(job, context, now, nowMs)
      case "seats": return this.seats()
    }
  }

  /** Writer settlement: at most BULK_LIMIT overdue unread receipts become `superseded` per call. */
  settleExpired(now: string): number {
    const overdueRows = this.tx
      .select({ messageId: receipts.messageId, recipientId: receipts.recipientId })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(and(eq(receipts.state, ReceiptState.Unread), lte(messages.expiresAt, now)))
      .orderBy(asc(messages.expiresAt), asc(messages.storeSeq), asc(receipts.recipientId))
      .limit(BULK_LIMIT)
      .all()

    for (const row of overdueRows) {
      this.tx.update(receipts)
        .set({ state: ReceiptState.Superseded, supersededAt: now })
        .where(and(
          eq(receipts.messageId, row.messageId),
          eq(receipts.recipientId, row.recipientId),
          eq(receipts.state, ReceiptState.Unread),
        ))
        .run()
    }
    return overdueRows.length
  }

  private reset(): DeliveryOutcome {
    const cleared = this.tx
      .update(deliveries)
      .set({ token: null, bindingId: null })
      .where(isNotNull(deliveries.token))
      .returning({ messageId: deliveries.messageId })
      .all().length
    return { result: { op: "reset", cleared }, changed: cleared > 0 }
  }

  private release(job: Extract<DeliveryJob, { op: "release" }>): DeliveryOutcome {
    const released = this.tx
      .update(runtimeBindings)
      .set({ active: false })
      .where(and(
        eq(runtimeBindings.active, true),
        eq(runtimeBindings.kind, job.kind),
        eq(runtimeBindings.descriptor, job.descriptor),
      ))
      .returning({ id: runtimeBindings.id })
      .all().length
    return { result: { op: "release", released }, changed: released > 0 }
  }

  private seats(): DeliveryOutcome {
    const activeSeats = this.tx
      .select({ name: teammates.name, kind: runtimeBindings.kind, descriptor: runtimeBindings.descriptor })
      .from(runtimeBindings)
      .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
      .where(and(
        eq(runtimeBindings.active, true),
        inArray(runtimeBindings.kind, [RuntimeBindingKind.Tmux, RuntimeBindingKind.Antigravity]),
      ))
      .all()
      .map((row) => ({ name: row.name, kind: row.kind as "tmux" | "antigravity", descriptor: row.descriptor }))
    return { result: { op: "seats", seats: activeSeats }, changed: false }
  }

  private claim(job: Extract<DeliveryJob, { op: "claim" }>, context: WaitContext, now: string, nowMs: number): DeliveryOutcome {
    const tx = this.tx
    const settled = this.settleExpired(now)
    const nextExpiryRow = tx
      .select({ earliestExpiry: min(messages.expiresAt) })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(and(eq(receipts.state, ReceiptState.Unread), gt(messages.expiresAt, now)))
      .get()
    const laterExpiry = nextExpiryRow?.earliestExpiry ?? null
    let expiryMs: number | null = laterExpiry === null ? null : Date.parse(laterExpiry)
    if (settled === BULK_LIMIT) expiryMs = nowMs

    const unreadReceiptMatch = tx
      .select({ one: sql`1` })
      .from(receipts)
      .where(and(
        eq(receipts.messageId, deliveries.messageId),
        eq(receipts.recipientId, deliveries.recipientId),
        eq(receipts.state, ReceiptState.Unread),
      ))
    const removed = tx
      .delete(deliveries)
      .where(and(isNull(deliveries.token), notExists(unreadReceiptMatch)))
      .returning({ messageId: deliveries.messageId })
      .all().length

    const busyRow = tx
      .select({ total: countDistinct(deliveries.recipientId) })
      .from(deliveries)
      .where(isNotNull(deliveries.token))
      .get()
    let freeSlots = Math.min(job.recipients, DELIVERY_RECIPIENT_LIMIT) - (busyRow?.total ?? 0)

    const claimedRecipients = tx
      .select({ recipientId: deliveries.recipientId })
      .from(deliveries)
      .where(isNotNull(deliveries.token))

    const waitingRecipients = tx
      .selectDistinct({ recipientId: deliveries.recipientId, name: teammates.name })
      .from(deliveries)
      .innerJoin(teammates, eq(teammates.id, deliveries.recipientId))
      .where(notInArray(deliveries.recipientId, claimedRecipients))
      .all()

    const attempts: DeliveryAttempt[] = []
    let nextMs: number | null = expiryMs

    for (const recipient of waitingRecipients) {
      const activeBindings = tx
        .select({
          id: runtimeBindings.id,
          kind: runtimeBindings.kind,
          descriptor: runtimeBindings.descriptor,
          route: runtimeBindings.route,
        })
        .from(runtimeBindings)
        .where(and(eq(runtimeBindings.teammateId, recipient.recipientId), eq(runtimeBindings.active, true)))
        .all()

      const paneBinding = job.panes
        ? activeBindings.find((binding) => binding.kind === RuntimeBindingKind.Tmux) ?? null
        : null
      const chatBinding = job.wake
        ? activeBindings.find((binding) => binding.kind !== RuntimeBindingKind.Tmux && binding.route !== null) ?? null
        : null
      if (paneBinding === null && chatBinding === null) continue

      const coverage = this.notices.waitCoverage(recipient.recipientId, context)
      const pendingRows = tx
        .select({
          id: messages.id,
          threadId: messages.threadId,
          priority: deliveries.priority,
          replyExpected: messages.replyExpected,
          sender: teammates.name,
          enqueuedAt: receipts.enqueuedAt,
          retryMs: deliveries.retryMs,
        })
        .from(deliveries)
        .innerJoin(receipts, DELIVERY_RECEIPT_JOIN)
        .innerJoin(messages, eq(messages.id, deliveries.messageId))
        .innerJoin(teammates, eq(teammates.id, messages.senderId))
        .where(and(eq(deliveries.recipientId, recipient.recipientId), NoticeRepository.eligibleReceipt(recipient.recipientId, now)))
        .orderBy(...DELIVERY_PRIORITY_ORDER)
        .all()
        .map((row) => ({
          id: row.id,
          urgent: row.priority === MessagePriority.Urgent,
          replyExpected: row.replyExpected,
          sender: row.sender,
          enqueuedAt: row.enqueuedAt,
          retryMs: row.retryMs ?? 0,
          covered: NoticeRepository.isThreadCovered(coverage, row.threadId),
        }))

      const openRows = pendingRows.filter((row) => !row.covered)
      const normalReplyTimes = openRows
        .filter((row) => !row.urgent && row.replyExpected)
        .map((row) => Date.parse(row.enqueuedAt))
      const quietAt = normalReplyTimes.length === 0
        ? null
        : Math.min(Math.max(...normalReplyTimes) + job.window.quietMs, Math.min(...normalReplyTimes) + job.window.maxMs)

      const triggers = openRows
        .map((row) => (row.urgent ? row.retryMs : row.replyExpected ? Math.max(quietAt!, row.retryMs) : null))
        .filter((timestamp): timestamp is number => timestamp !== null)
      const wakesNow = triggers.some((timestamp) => timestamp <= nowMs)

      const futureWakePoints = [
        ...triggers.filter((timestamp) => timestamp > nowMs),
        ...openRows.filter((row) => wakesNow && row.retryMs > nowMs).map((row) => row.retryMs),
        ...(pendingRows.some((row) => row.covered && (row.urgent || row.replyExpected)) ? [nowMs + 1000] : []),
      ]
      for (const wakeAt of futureWakePoints) {
        nextMs = Math.min(nextMs ?? wakeAt, wakeAt)
      }

      const dueRows = wakesNow ? openRows.filter((row) => row.retryMs <= nowMs).slice(0, DELIVERY_REF_LIMIT) : []
      if (dueRows.length === 0 || freeSlots <= 0) continue

      freeSlots--
      const token = randomUUID()
      const bindingId = (chatBinding ?? paneBinding)!.id
      tx.update(deliveries)
        .set({ token, bindingId })
        .where(and(
          eq(deliveries.recipientId, recipient.recipientId),
          inArray(deliveries.messageId, dueRows.map((row) => row.id)),
        ))
        .run()

      const wake = chatBinding === null
        ? null
        : { kind: chatBinding.kind, chat: chatBinding.descriptor, route: chatBinding.route! }
      attempts.push({
        token,
        bindingId,
        paneBindingId: paneBinding?.id ?? null,
        descriptor: paneBinding?.descriptor ?? null,
        wake,
        recipientId: recipient.recipientId,
        recipient: recipient.name,
        ...this.attemptSummary(recipient.recipientId, dueRows, now),
      })
    }

    return { result: { op: "claim", attempts, nextMs }, changed: settled > 0 || removed > 0 || attempts.length > 0 }
  }

  private attemptSummary(
    recipientId: string,
    rows: { id: string; urgent: boolean; sender: string }[],
    now: string,
  ): Omit<RecheckedAttempt, "wake" | "messages"> {
    const senderCounts = new Map<string, number>()
    for (const row of rows) {
      senderCounts.set(row.sender, (senderCounts.get(row.sender) ?? 0) + 1)
    }
    const unreadRow = this.tx
      .select({ total: count() })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(NoticeRepository.eligibleReceipt(recipientId, now))
      .get()

    return {
      urgent: rows.some((row) => row.urgent),
      refs: rows.map((row) => row.id),
      senders: [...senderCounts].map(([name, messageCount]) => ({ name, count: messageCount })),
      unreadTotal: unreadRow?.total ?? 0,
    }
  }

  private recheck(job: Extract<DeliveryJob, { op: "recheck" }>, context: WaitContext, now: string): DeliveryOutcome {
    const tx = this.tx
    const targetId = job.targetBindingId ?? job.bindingId
    const targetBinding = tx
      .select({
        teammateId: runtimeBindings.teammateId,
        kind: runtimeBindings.kind,
        descriptor: runtimeBindings.descriptor,
        route: runtimeBindings.route,
      })
      .from(runtimeBindings)
      .where(and(eq(runtimeBindings.id, targetId), eq(runtimeBindings.active, true)))
      .get()
    const validTarget = targetBinding !== undefined
      && (targetBinding.kind === RuntimeBindingKind.Tmux || targetBinding.route !== null)
    const coverage = validTarget ? this.notices.waitCoverage(targetBinding.teammateId, context) : { all: true as const }

    const claimedRows = tx
      .select({
        id: deliveries.messageId,
        recipientId: deliveries.recipientId,
        priority: deliveries.priority,
        sender: teammates.name,
        receiptState: receipts.state,
        expiresAt: messages.expiresAt,
        threadId: messages.threadId,
      })
      .from(deliveries)
      .innerJoin(receipts, DELIVERY_RECEIPT_JOIN)
      .innerJoin(messages, eq(messages.id, deliveries.messageId))
      .innerJoin(teammates, eq(teammates.id, messages.senderId))
      .where(and(eq(deliveries.token, job.token), eq(deliveries.bindingId, job.bindingId)))
      .orderBy(...DELIVERY_PRIORITY_ORDER)
      .all()

    if (claimedRows.length === 0) return { result: { op: "recheck", attempt: null }, changed: false }

    const keptRows: { id: string; urgent: boolean; sender: string }[] = []
    let changed = false

    for (const row of claimedRows) {
      const isEligible = row.receiptState === ReceiptState.Unread
        && (row.expiresAt === null || row.expiresAt > now)
      const deliveryKey = and(eq(deliveries.messageId, row.id), eq(deliveries.recipientId, row.recipientId))
      if (!isEligible) {
        tx.delete(deliveries).where(deliveryKey).run()
        changed = true
      } else if (!validTarget || row.recipientId !== targetBinding.teammateId || NoticeRepository.isThreadCovered(coverage, row.threadId)) {
        tx.update(deliveries).set({ token: null, bindingId: null }).where(deliveryKey).run()
        changed = true
      } else {
        keptRows.push({
          id: row.id,
          urgent: row.priority === MessagePriority.Urgent,
          sender: row.sender,
        })
      }
    }

    if (keptRows.length === 0 || !validTarget) return { result: { op: "recheck", attempt: null }, changed }
    const wake = targetBinding.kind === RuntimeBindingKind.Tmux
      ? null
      : { kind: targetBinding.kind, chat: targetBinding.descriptor, route: targetBinding.route! }
    const fullMessages = wake === null ? [] : keptRows.map((row) => this.views.message(row.id))
    return {
      result: {
        op: "recheck",
        attempt: { ...this.attemptSummary(targetBinding.teammateId, keptRows, now), wake, messages: fullMessages },
      },
      changed,
    }
  }

  private finish(job: Extract<DeliveryJob, { op: "finish" }>, now: string, nowMs: number): DeliveryOutcome {
    const tx = this.tx
    const claimedRows = tx
      .select({
        messageId: deliveries.messageId,
        recipientId: deliveries.recipientId,
        attempts: deliveries.attempts,
      })
      .from(deliveries)
      .where(and(eq(deliveries.token, job.token), eq(deliveries.bindingId, job.bindingId)))
      .all()

    if (claimedRows.length === 0) {
      return { result: { op: "finish", completed: 0, retried: 0, dropped: 0 }, changed: false }
    }
    const claimedIds = new Set(claimedRows.map((row) => row.messageId))
    if (job.accepted.some((id) => !claimedIds.has(id))) {
      fail(OperationCode.InvalidRequest, "accepted reference was not claimed by this attempt")
    }

    const targetId = job.targetBindingId ?? job.bindingId
    const targetStillActive = tx
      .select({ id: runtimeBindings.id })
      .from(runtimeBindings)
      .where(and(eq(runtimeBindings.id, targetId), eq(runtimeBindings.active, true)))
      .get() !== undefined
    const acceptedIds = new Set(targetStillActive ? job.accepted : [])

    let completed = 0
    let retried = 0
    let dropped = 0

    for (const row of claimedRows) {
      const deliveryKey = and(eq(deliveries.messageId, row.messageId), eq(deliveries.recipientId, row.recipientId))
      if (acceptedIds.has(row.messageId)) {
        completed++
        const unexpiredMessage = tx
          .select({ id: messages.id })
          .from(messages)
          .where(and(
            eq(messages.id, receipts.messageId),
            or(isNull(messages.expiresAt), gt(messages.expiresAt, now)),
          ))
        tx.update(receipts)
          .set({
            notifiedAt: now,
            ...(job.read === true ? { state: ReceiptState.Read, readAt: now } : {}),
          })
          .where(and(
            eq(receipts.messageId, row.messageId),
            eq(receipts.recipientId, row.recipientId),
            eq(receipts.state, ReceiptState.Unread),
            exists(unexpiredMessage),
          ))
          .run()
        tx.delete(deliveries).where(deliveryKey).run()
      } else if (job.rest === DeliveryMode.Drop && targetStillActive) {
        dropped++
        tx.delete(deliveries).where(deliveryKey).run()
      } else {
        retried++
        const nextRetryMs = nowMs + Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_CAP_MS)
        tx.update(deliveries)
          .set({ token: null, bindingId: null, attempts: row.attempts + 1, retryMs: nextRetryMs })
          .where(deliveryKey)
          .run()
      }
    }
    return { result: { op: "finish", completed, retried, dropped }, changed: true }
  }
}

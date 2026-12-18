import { randomUUID } from "node:crypto"
import { and, asc, count, countDistinct, desc, eq, exists, gt, inArray, isNotNull, isNull, lte, min, notExists, notInArray, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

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
  BindingNotice,
  DeliveryAttempt,
  DeliveryJob,
  DeliveryResult,
  NoticesData,
  NoticesInput,
  RecheckedAttempt,
} from "@ttt/core"
import {
  array,
  choice,
  deliveries,
  fail,
  messageId,
  messages,
  parseObject,
  receipts,
  runtimeBindings,
  sequence,
  teammates,
  unique,
  uuid,
  waits,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ResultCodec } from "../mailbox/result-codec.ts"
import { ViewBuilder } from "./view-builder.ts"
import { WaitRepository } from "./wait-repository.ts"
import type { WaitContext } from "./wait-repository.ts"

const codec = new ResultCodec()
const NOTICE_BINDING_LIMIT = 16
const NOTICE_THREAD_LIMIT = 100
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

type WaitCoverage = { all: true } | { all: false; threadIds: Set<string> }
type DeliveryOutcome = { result: DeliveryResult; changed: boolean }

/** Unread notices, delivery batching, expiry settlement and scheduler delivery jobs in one transaction. */
export class NoticeRepository {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  /**
   * The one unread-eligibility rule shared by notices, consuming reads and wait admission: the recipient's
   * receipt is unread and its message is not expired at `now`.
   */
  static eligibleReceipt(recipientId: string | null, now: string): SQL {
    const unreadAndUnexpired = and(
      eq(receipts.state, ReceiptState.Unread),
      or(isNull(messages.expiresAt), gt(messages.expiresAt, now)),
    )!
    return recipientId === null
      ? unreadAndUnexpired
      : and(eq(receipts.recipientId, recipientId), unreadAndUnexpired)!
  }

  static parseInput(value: unknown): NoticesInput {
    const parsed = parseObject(value, ["bindings", "max"])
    const bindings = unique(array(parsed["bindings"], uuid), (id) => id)
    if (bindings.length === 0 || bindings.length > NOTICE_BINDING_LIMIT) fail(OperationCode.InvalidRequest, "notice binding count")
    return { bindings, max: sequence(parsed["max"], 1, NOTICE_THREAD_LIMIT) }
  }

  /** Closed decoding: one entry per requested binding, in order; counts and thread pages agree. */
  static decode(value: unknown, input: NoticesInput): NoticesData {
    return decodeNotices(value, input)
  }

  /**
   * Receipt-neutral lookup in the caller's read transaction. Scope (recipient, expiry, live-wait cover)
   * applies before `max`; omitted threads are counted, so a partial page is never complete.
   * ponytail: `context.live` is sampled at dispatch; a socket closing before this read can suppress once.
   * The next lookup rescans; exact withdrawal timing needs the FND-133 lifecycle-revision retry.
   */
  notices(input: NoticesInput, now: string, context: WaitContext): NoticesData {
    return { bindings: input.bindings.map((bindingId) => this.bindingNotice(bindingId, input.max, now, context)) }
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
   * cannot clear newer work. External acceptance and this commit are not atomic: a crash between them
   * repeats one notice per accepted reference.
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

  private bindingNotice(bindingId: string, max: number, now: string, context: WaitContext): BindingNotice {
    const tx = this.tx
    const activeBinding = tx
      .select({ teammateId: runtimeBindings.teammateId, sessionId: teammates.sessionId })
      .from(runtimeBindings)
      .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
      .where(and(eq(runtimeBindings.id, bindingId), eq(runtimeBindings.active, true)))
      .get()
    if (activeBinding === undefined) return { bindingId, state: "stale" }

    const actor = this.views.identity(activeBinding)
    const coverage = this.waitCoverage(actor.teammateId, context)
    const unreadRows = tx
      .select({
        messageId: messages.id,
        threadId: messages.threadId,
        priority: messages.priority,
        replyExpected: messages.replyExpected,
      })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(NoticeRepository.eligibleReceipt(actor.teammateId, now))
      .orderBy(asc(messages.createdAt), asc(sql`coalesce(${receipts.mailboxSeq}, 0)`), asc(messages.id))
      .all()

    let suppressed = 0
    let urgent = 0
    let waking = 0
    const threadMap = new Map<string, { threadId: string; unread: number; firstMessageId: string }>()
    for (const row of unreadRows) {
      if (isThreadCovered(coverage, row.threadId)) {
        suppressed++
        continue
      }
      const isUrgent = row.priority === MessagePriority.Urgent
      if (isUrgent) urgent++
      if (isUrgent || row.replyExpected) waking++
      const existingGroup = threadMap.get(row.threadId)
      if (existingGroup === undefined) {
        threadMap.set(row.threadId, { threadId: row.threadId, unread: 1, firstMessageId: row.messageId })
      } else {
        existingGroup.unread++
      }
    }

    const allGroups = [...threadMap.values()]
    const shownThreads = allGroups.slice(0, max)
    return {
      bindingId,
      state: "active",
      actor,
      eligible: unreadRows.length - suppressed,
      urgent,
      waking,
      suppressed,
      threads: shownThreads,
      remainingThreads: allGroups.length - shownThreads.length,
    }
  }

  /** Threads covered by a live, unexpired wait of `actor`: any-mail covers all, a thread wait covers its thread. */
  private waitCoverage(actorId: string, context: WaitContext): WaitCoverage {
    const liveWaits = this.tx
      .select()
      .from(waits)
      .where(and(eq(waits.actorId, actorId), eq(waits.state, "active")))
      .all()
      .filter((waitRow) => WaitRepository.covers(waitRow, context))
    if (liveWaits.some((waitRow) => waitRow.kind === "any")) return { all: true }
    const threadIds = new Set<string>()
    for (const waitRow of liveWaits) {
      if (waitRow.threadId !== null) threadIds.add(waitRow.threadId)
    }
    return { all: false, threadIds }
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
    // Each claim settles one bounded expiry batch first; a full batch asks for an immediate next claim.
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

    // Work for receipts that left `unread` is obsolete.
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
      // REQ-32: at most one active pane and one active chat binding per teammate.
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

      const coverage = this.waitCoverage(recipient.recipientId, context)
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
          covered: isThreadCovered(coverage, row.threadId),
        }))

      // Covered work keeps its times. Wait expiry has no event, so due covered work rechecks each second.
      const openRows = pendingRows.filter((row) => !row.covered)
      const normalReplyTimes = openRows
        .filter((row) => !row.urgent && row.replyExpected)
        .map((row) => Date.parse(row.enqueuedAt))
      const quietAt = normalReplyTimes.length === 0
        ? null
        : Math.min(Math.max(...normalReplyTimes) + job.window.quietMs, Math.min(...normalReplyTimes) + job.window.maxMs)

      // Only urgent or reply-needed mail wakes; FYI mail rides along with whatever wakes next.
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
      // Full capacity: the next finished attempt claims again.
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

  /**
   * Three-way pre-send recheck (DEC-171): verify the exact target binding still belongs to the claimed recipient
   * (returning fresh route data for native wakes), drop terminal delivery rows (read, cancelled, superseded or
   * expired), release wait-covered rows without touching retry counters or times, and rebuild the eligible summary.
   */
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
    const coverage = validTarget ? this.waitCoverage(targetBinding.teammateId, context) : { all: true as const }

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
      } else if (!validTarget || row.recipientId !== targetBinding.teammateId || isThreadCovered(coverage, row.threadId)) {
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

    // A token with no rows is a stale attempt: it changes nothing.
    if (claimedRows.length === 0) {
      return { result: { op: "finish", completed: 0, retried: 0, dropped: 0 }, changed: false }
    }
    const claimedIds = new Set(claimedRows.map((row) => row.messageId))
    if (job.accepted.some((id) => !claimedIds.has(id))) {
      fail(OperationCode.InvalidRequest, "accepted reference was not claimed by this attempt")
    }

    // A replaced binding cannot complete receipts: its accepted work retries for the current seat.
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

function isThreadCovered(coverage: WaitCoverage, threadId: string): boolean {
  return coverage.all || coverage.threadIds.has(threadId)
}

function decodeNotices(value: unknown, input: NoticesInput): NoticesData {
  const container = parseObject(value, ["bindings"])
  const bindings = array(container["bindings"], (item): BindingNotice => {
    const rawNotice = item as Record<string, unknown> | null
    if (rawNotice?.["state"] === "stale") {
      const staleEntry = parseObject(item, ["bindingId", "state"])
      return { bindingId: uuid(staleEntry["bindingId"]), state: "stale" }
    }
    const activeEntry = parseObject(item, [
      "bindingId", "state", "actor", "eligible", "urgent", "waking", "suppressed", "threads", "remainingThreads",
    ])
    choice(activeEntry["state"], ["active"])
    const threadItems = unique(array(activeEntry["threads"], (threadItem) => {
      const parsedThread = parseObject(threadItem, ["threadId", "unread", "firstMessageId"])
      return {
        threadId: messageId(parsedThread["threadId"]),
        unread: sequence(parsedThread["unread"], 1),
        firstMessageId: messageId(parsedThread["firstMessageId"]),
      }
    }), (threadItem) => threadItem.threadId)

    const notice: Extract<BindingNotice, { state: "active" }> = {
      bindingId: uuid(activeEntry["bindingId"]),
      state: "active",
      actor: codec.identityView(activeEntry["actor"]),
      eligible: sequence(activeEntry["eligible"]),
      urgent: sequence(activeEntry["urgent"]),
      waking: sequence(activeEntry["waking"]),
      suppressed: sequence(activeEntry["suppressed"]),
      threads: threadItems,
      remainingThreads: sequence(activeEntry["remainingThreads"]),
    }
    const shownCount = threadItems.reduce((sum, threadItem) => sum + threadItem.unread, 0)
    if (
      threadItems.length > input.max
      || shownCount > notice.eligible
      || notice.urgent > notice.waking
      || notice.waking > notice.eligible
      || (notice.remainingThreads > 0) !== (shownCount < notice.eligible)
      || (threadItems.length === 0 && notice.eligible > 0)
    ) {
      fail(OperationCode.InvalidRequest, "inconsistent notice counts")
    }
    return notice
  })
  if (bindings.length !== input.bindings.length || bindings.some((binding, index) => binding.bindingId !== input.bindings[index])) {
    fail(OperationCode.InvalidRequest, "notice bindings differ from query")
  }
  return { bindings }
}

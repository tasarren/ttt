import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import { z } from "zod"

import { MessagePriority, OperationCode, ReceiptState } from "@ttt/core"
import type { BindingNotice, NoticesData, NoticesInput } from "@ttt/core"
import {
  fail,
  messageIdSchema,
  messages,
  parseWithOperationError,
  receipts,
  runtimeBindings,
  safeIntSchema,
  teammates,
  uuidSchema,
  waits,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ViewBuilder } from "./view-builder.ts"
import { WaitRepository } from "./wait-repository.ts"
import type { WaitContext } from "./wait-repository.ts"

const NOTICE_BINDING_LIMIT = 16
const NOTICE_THREAD_LIMIT = 100

const IdentityViewSchema = z.strictObject({
  sessionId: uuidSchema,
  teammateId: uuidSchema,
  session: z.string(),
  teammate: z.string(),
})

const NoticesInputSchema = z.strictObject({
  bindings: z.array(uuidSchema),
  max: safeIntSchema(1, NOTICE_THREAD_LIMIT),
}).superRefine((input, context) => {
  if (input.bindings.length === 0 || input.bindings.length > NOTICE_BINDING_LIMIT) {
    context.addIssue({ code: "custom", message: "notice binding count" })
  }
  if (new Set(input.bindings).size !== input.bindings.length) {
    context.addIssue({ code: "custom", message: "duplicate reference" })
  }
})

const StaleBindingNoticeSchema = z.strictObject({
  bindingId: uuidSchema,
  state: z.literal("stale"),
})

const ThreadNoticeSchema = z.strictObject({
  threadId: messageIdSchema,
  unread: safeIntSchema(1),
  firstMessageId: messageIdSchema,
})

const ActiveBindingNoticeSchema = z.strictObject({
  bindingId: uuidSchema,
  state: z.literal("active"),
  actor: IdentityViewSchema,
  eligible: safeIntSchema(0),
  urgent: safeIntSchema(0),
  waking: safeIntSchema(0),
  suppressed: safeIntSchema(0),
  threads: z.array(ThreadNoticeSchema),
  remainingThreads: safeIntSchema(0),
})

const NoticesDataSchema = z.strictObject({
  bindings: z.array(z.discriminatedUnion("state", [StaleBindingNoticeSchema, ActiveBindingNoticeSchema])),
})

export type WaitCoverage = { all: true } | { all: false; threadIds: Set<string> }

/** Read-only unread notices and shared unread/wait-coverage eligibility rules. */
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

  /** True when `threadId` is suppressed by an active wait in `coverage`. */
  static isThreadCovered(coverage: WaitCoverage, threadId: string): boolean {
    return coverage.all || coverage.threadIds.has(threadId)
  }

  static parseInput(value: unknown): NoticesInput {
    return parseWithOperationError(NoticesInputSchema, value)
  }

  /** Closed Zod decoding: one entry per requested binding, in order; counts and thread pages agree. */
  static decode(value: unknown, input: NoticesInput): NoticesData {
    const data = parseWithOperationError(NoticesDataSchema, value)
    for (const notice of data.bindings) {
      if (notice.state === "stale") continue
      if (new Set(notice.threads.map((threadItem) => threadItem.threadId)).size !== notice.threads.length) {
        fail(OperationCode.InvalidRequest, "duplicate reference")
      }
      const shownCount = notice.threads.reduce((sum, threadItem) => sum + threadItem.unread, 0)
      if (
        notice.threads.length > input.max
        || shownCount > notice.eligible
        || notice.urgent > notice.waking
        || notice.waking > notice.eligible
        || (notice.remainingThreads > 0) !== (shownCount < notice.eligible)
        || (notice.threads.length === 0 && notice.eligible > 0)
      ) {
        fail(OperationCode.InvalidRequest, "inconsistent notice counts")
      }
    }
    if (
      data.bindings.length !== input.bindings.length
      || data.bindings.some((binding, index) => binding.bindingId !== input.bindings[index])
    ) {
      fail(OperationCode.InvalidRequest, "notice bindings differ from query")
    }
    return data
  }

  /**
   * Receipt-neutral lookup in the caller's read transaction. Scope (recipient, expiry, live-wait cover)
   * applies before `max`; omitted threads are counted, so a partial page is never complete.
   */
  notices(input: NoticesInput, now: string, context: WaitContext): NoticesData {
    return { bindings: input.bindings.map((bindingId) => this.bindingNotice(bindingId, input.max, now, context)) }
  }

  /** Threads covered by a live, unexpired wait of `actor`: any-mail covers all, a thread wait covers its thread. */
  waitCoverage(actorId: string, context: WaitContext): WaitCoverage {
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

  private bindingNotice(bindingId: string, max: number, now: string, context: WaitContext): BindingNotice {
    const activeBinding = this.tx
      .select({ teammateId: runtimeBindings.teammateId, sessionId: teammates.sessionId })
      .from(runtimeBindings)
      .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
      .where(and(eq(runtimeBindings.id, bindingId), eq(runtimeBindings.active, true)))
      .get()
    if (activeBinding === undefined) return { bindingId, state: "stale" }

    const actor = this.views.identity(activeBinding)
    const coverage = this.waitCoverage(actor.teammateId, context)
    const unreadRows = this.tx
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
      if (NoticeRepository.isThreadCovered(coverage, row.threadId)) {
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
}

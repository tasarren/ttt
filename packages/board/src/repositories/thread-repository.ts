import { and, asc, count, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, max, notExists, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

import { OperationCode, ThreadAction, ThreadFilterState, ThreadState } from "@ttt/core"
import type { ActorRef, IdentityViewV1, ThreadListItemV1, ThreadSummaryV1, ThreadsDataV1 } from "@ttt/core"
import {
  array,
  boolean,
  choice,
  fail,
  messageId,
  messageRecipients,
  messages,
  nullable,
  parseObject,
  receipts,
  sequence,
  sessions,
  stamp,
  teammates,
  text,
  threads,
  unique,
  uuid,
} from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ResultCodec } from "../mailbox/result-codec.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { ViewBuilder } from "./view-builder.ts"

export type ThreadListInput = {
  actorId: string
  session: string
  state: ThreadFilterState | null
  participant: string | null
  poster: string | null
  max: number
  staleMinutes: number
}

type ThreadUpdate = { actor: ActorRef; threadId: string; action: ThreadAction; title: string | null }

type ThreadHeaderRow = {
  id: string
  ref: string | null
  creatorSessionId: string | null
  subject: string | null
  state: string
  closedAt: string | null
  closedBy: string | null
  rootSenderId: string | null
}

const codec = new ResultCodec()

/** Bounded participant footer: one thread can have an audience too large for a whole list result. */
const PARTICIPANT_LIMIT = 100
const IDLE_CLOSE_BATCH_LIMIT = 100
const IDLE_CLOSE_WINDOW_MS = 86_400_000
const SHORT_ID_RE = /^(T\d{8}-\d+)(?:\.(\d+))?$/

/** Thread lifecycle, participant queries, short-ID lookup and listing inside one transaction. */
export class ThreadRepository {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  /** Closed decoding of a `threads` query result; counts must agree. */
  static decodeList(value: unknown): ThreadsDataV1 {
    const container = parseObject(value, ["session", "threads", "remaining", "total"])
    const threadItems = unique(array(container["threads"], (item) => {
      const entry = parseObject(item, [
        "threadId", "ref", "creatorSessionId", "subject", "state", "closedAt", "closedBy", "rootSender",
        "participants", "participantsTruncated", "lastActivityAt", "messages", "unread", "stale", "fallback", "fallbackTruncated",
      ])
      return {
        threadId: messageId(entry["threadId"]),
        ref: nullable(entry["ref"], text),
        creatorSessionId: nullable(entry["creatorSessionId"], uuid),
        subject: nullable(entry["subject"], text),
        state: choice(entry["state"], Object.values(ThreadState)),
        closedAt: nullable(entry["closedAt"], stamp),
        closedBy: nullable(entry["closedBy"], codec.identityView),
        rootSender: nullable(entry["rootSender"], codec.identityView),
        participants: unique(array(entry["participants"], codec.identityView), (participant) => participant.teammateId),
        participantsTruncated: boolean(entry["participantsTruncated"]),
        lastActivityAt: stamp(entry["lastActivityAt"]),
        messages: sequence(entry["messages"]),
        unread: sequence(entry["unread"]),
        stale: boolean(entry["stale"]),
        fallback: nullable(entry["fallback"], text),
        fallbackTruncated: boolean(entry["fallbackTruncated"]),
      }
    }), (thread) => thread.threadId)
    const total = sequence(container["total"])
    const remaining = sequence(container["remaining"])
    if (threadItems.length + remaining !== total) fail(OperationCode.InvalidRequest, "inconsistent thread list counts")
    return { session: text(container["session"]), threads: threadItems, remaining, total }
  }

  /** The stored thread header, with identities resolved. A thread ID is a root message ID. */
  read(id: string): ThreadSummaryV1 {
    const row = this.tx.select().from(threads).where(eq(threads.id, id)).get()
    if (row === undefined) fail(OperationCode.UnknownMessage)
    return this.summary(row)
  }

  /** Participation is derived: a sender or recipient of any committed message in the thread. */
  isParticipant(threadId: string, teammateId: string): boolean {
    const found = this.tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.threadId, threadId),
        or(eq(messages.senderId, teammateId), this.recipientExists(teammateId)),
      ))
      .limit(1)
      .get()
    return found !== undefined
  }

  /** A refusal before registration, so an ordinary reply to a closed thread leaves no teammate behind. */
  assertReplyOpen(inReplyTo: string): void {
    const row = this.tx
      .select({ state: threads.state })
      .from(messages)
      .innerJoin(threads, eq(threads.id, messages.threadId))
      .where(eq(messages.id, inReplyTo))
      .get()
    if (row === undefined) fail(OperationCode.UnknownMessage)
    if (row.state === ThreadState.Closed) fail(OperationCode.ThreadClosed)
  }

  /** `reply --reopen`: only a participant may reopen; an already-open thread needs no change. */
  reopenForReply(threadId: string, teammateId: string): boolean {
    const thread = this.read(threadId)
    if (thread.state === ThreadState.Open) return false
    if (!this.isParticipant(threadId, teammateId)) fail(OperationCode.NotParticipant)
    this.tx.update(threads).set({ state: ThreadState.Open, closedAt: null, closedBy: null }).where(eq(threads.id, threadId)).run()
    return true
  }

  /** Idempotent title/close/reopen by any participant; the single writer orders it against replies. */
  update(input: ThreadUpdate, now: string): { thread: ThreadSummaryV1; changed: boolean } {
    const tx = this.tx
    const actor = this.views.identity(input.actor)
    // A message ID names its thread.
    const stored = this.storedId(input.threadId) ?? fail(OperationCode.UnknownMessage)
    const messageRow = tx.select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, stored)).get()
    const threadId = messageRow?.threadId ?? stored
    const found = this.read(threadId)
    if (!this.isParticipant(threadId, actor.teammateId)) fail(OperationCode.NotParticipant)
    let changed = false
    switch (input.action) {
      case ThreadAction.Title:
        if (input.title === null) fail(OperationCode.InvalidRequest, "title is required")
        if (found.subject !== input.title) {
          tx.update(threads).set({ subject: input.title }).where(eq(threads.id, threadId)).run()
          changed = true
        }
        break
      case ThreadAction.Close:
        if (found.state !== ThreadState.Closed) {
          tx.update(threads)
            .set({ state: ThreadState.Closed, closedAt: stamp(now), closedBy: actor.teammateId })
            .where(eq(threads.id, threadId))
            .run()
          changed = true
        }
        break
      case ThreadAction.Reopen:
        if (found.state !== ThreadState.Open) {
          tx.update(threads)
            .set({ state: ThreadState.Open, closedAt: null, closedBy: null })
            .where(eq(threads.id, threadId))
            .run()
          changed = true
        }
        break
    }
    return { thread: this.read(threadId), changed }
  }

  /** Participant IDs in order of first appearance, without `except`, at most `limit`. */
  participantIds(threadId: string, except: string | null, limit: number): string[] {
    const senderRows = this.tx
      .select({ id: messages.senderId, seq: messages.storeSeq })
      .from(messages)
      .where(eq(messages.threadId, threadId))
      .orderBy(asc(messages.storeSeq))
      .all()
      .map((row) => ({ id: row.id, seq: row.seq, position: -1 }))

    const recipientRows = this.tx
      .select({ id: messageRecipients.teammateId, seq: messages.storeSeq, position: messageRecipients.position })
      .from(messages)
      .innerJoin(messageRecipients, eq(messageRecipients.messageId, messages.id))
      .where(eq(messages.threadId, threadId))
      .orderBy(asc(messages.storeSeq), asc(messageRecipients.position))
      .all()

    const appearances = [...senderRows, ...recipientRows].sort((left, right) => (
      left.seq !== right.seq ? left.seq - right.seq : left.position - right.position
    ))

    const ordered: string[] = []
    const seen = new Set<string>()
    for (const appearance of appearances) {
      if (seen.has(appearance.id)) continue
      seen.add(appearance.id)
      if (appearance.id === except) continue
      ordered.push(appearance.id)
      if (ordered.length >= limit) break
    }
    return ordered
  }

  /**
   * The stored ID behind a typed one: `T20261217-4.3` (message), `T20261217-4` (thread) or a stored `ttt-...` ID,
   * which is returned as is. Null when a short ID names nothing.
   */
  storedId(id: string): string | null {
    const shortMatch = SHORT_ID_RE.exec(id)
    if (shortMatch === null) return id
    const [, ref, seq] = shortMatch
    if (ref === undefined) return null
    if (seq === undefined) {
      return this.tx.select({ id: threads.id }).from(threads).where(eq(threads.ref, ref)).get()?.id ?? null
    }
    return this.tx
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(threads, eq(threads.id, messages.threadId))
      .where(and(eq(threads.ref, ref), eq(messages.threadSeq, Number(seq))))
      .get()?.id ?? null
  }

  /**
   * Threads close by themselves: open, no message for 24 h, no owed reply. Closed by the root sender; a thread
   * without one stays open. Runs inside writer operations (send, reply, read).
   * ponytail: up to 100 per call and a scan of open threads; add an activity column if open threads stay in thousands.
   */
  closeIdle(now: string): void {
    const tx = this.tx
    const cutoff = new Date(Date.parse(now) - IDLE_CLOSE_WINDOW_MS).toISOString()
    const recentMessages = tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.threadId, threads.id), gte(messages.createdAt, cutoff)))

    const candidateThreads = tx
      .select({ id: threads.id, rootSenderId: threads.rootSenderId })
      .from(threads)
      .where(and(
        eq(threads.state, ThreadState.Open),
        isNotNull(threads.rootSenderId),
        lt(threads.createdAt, cutoff),
        notExists(recentMessages),
      ))
      .all()

    let closedCount = 0
    for (const candidate of candidateThreads) {
      if (closedCount >= IDLE_CLOSE_BATCH_LIMIT) break
      if (this.hasOwedReply(candidate.id)) continue
      tx.update(threads)
        .set({ state: ThreadState.Closed, closedAt: now, closedBy: candidate.rootSenderId })
        .where(eq(threads.id, candidate.id))
        .run()
      closedCount++
    }
  }

  /**
   * `ttt send` without a thread: the newest open unnamed thread whose participants are exactly the actor and
   * `targets`. Null: open a new one.
   */
  reusable(actorId: string, targets: string[]): string | null {
    const tx = this.tx
    const wantedSet = new Set([actorId, ...targets])
    const sentThreadIds = tx
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(eq(messages.senderId, actorId))
      .all()
      .map((row) => row.threadId)

    const receivedThreadIds = tx
      .selectDistinct({ threadId: messages.threadId })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(eq(receipts.recipientId, actorId))
      .all()
      .map((row) => row.threadId)

    const actorThreadIds = [...new Set([...sentThreadIds, ...receivedThreadIds])]
    if (actorThreadIds.length === 0) return null

    const openUnnamed = tx
      .select({ id: threads.id })
      .from(threads)
      .where(and(inArray(threads.id, actorThreadIds), eq(threads.state, ThreadState.Open), isNull(threads.subject)))
      .all()

    let bestThreadId: string | null = null
    let bestStoreSeq = -1
    for (const candidate of openUnnamed) {
      const people = this.participantIds(candidate.id, null, wantedSet.size + 1)
      if (people.length !== wantedSet.size) continue
      if (!people.every((personId) => wantedSet.has(personId))) continue
      const latestSeqRow = tx
        .select({ latestSeq: max(messages.storeSeq) })
        .from(messages)
        .where(eq(messages.threadId, candidate.id))
        .get()
      const latestSeq = latestSeqRow?.latestSeq ?? -1
      if (latestSeq > bestStoreSeq) {
        bestStoreSeq = latestSeq
        bestThreadId = candidate.id
      }
    }
    return bestThreadId
  }

  /**
   * Newest activity first. Filters are applied inside one bounded query; `fits` lets the caller stop adding
   * items before the encoded frame would exceed its limit.
   */
  list(input: ThreadListInput, now: string, fits: (data: ThreadsDataV1) => boolean): ThreadsDataV1 {
    const tx = this.tx
    const session = tx
      .select({ id: sessions.id, name: sessions.name })
      .from(sessions)
      .where(eq(sessions.nameKey, input.session.toLowerCase()))
      .get()
    if (session === undefined) fail(OperationCode.UnknownActor, `unknown session ${input.session}`)

    const participantId = input.participant === null ? null : this.teammateIdByName(session.id, input.participant)
    const posterId = input.poster === null ? null : this.teammateIdByName(session.id, input.poster)

    const conditions: SQL[] = [eq(threads.creatorSessionId, session.id)]
    if (participantId !== null) {
      const participated = tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.threadId, threads.id),
          or(eq(messages.senderId, participantId), this.recipientExists(participantId)),
        ))
      conditions.push(exists(participated))
    }
    if (posterId !== null) conditions.push(eq(threads.rootSenderId, posterId))

    const aggregatedRows = tx
      .select({
        id: threads.id,
        ref: threads.ref,
        creatorSessionId: threads.creatorSessionId,
        subject: threads.subject,
        state: threads.state,
        closedAt: threads.closedAt,
        closedBy: threads.closedBy,
        rootSenderId: threads.rootSenderId,
        createdAt: threads.createdAt,
        latestMessageAt: max(messages.createdAt),
        messageCount: count(messages.id),
        asks: sql<number>`coalesce(max(${messages.replyExpected}), 0)`,
      })
      .from(threads)
      .leftJoin(messages, eq(messages.threadId, threads.id))
      .where(and(...conditions))
      .groupBy(threads.id)
      .all()

    const cutoff = new Date(Date.parse(now) - input.staleMinutes * 60_000).toISOString()
    const cutoffMs = Date.parse(cutoff)
    const matchingRows = aggregatedRows
      .map((row) => ({ ...row, lastActivityAt: row.latestMessageAt ?? row.createdAt }))
      .filter((row) => {
        if (input.state === null) return true
        // A thread holding one no-reply message is not open work.
        if (input.state === ThreadFilterState.Open) return row.state === ThreadState.Open && !(row.messageCount === 1 && row.asks === 0)
        if (input.state === ThreadFilterState.Closed) return row.state === ThreadState.Closed
        return input.staleMinutes > 0 && row.state === ThreadState.Open && row.lastActivityAt < cutoff
      })
      .sort((left, right) => {
        if (left.lastActivityAt !== right.lastActivityAt) return right.lastActivityAt.localeCompare(left.lastActivityAt)
        return right.id.localeCompare(left.id)
      })

    const total = matchingRows.length
    const items: ThreadListItemV1[] = []
    for (const row of matchingRows.slice(0, input.max)) {
      const participants = this.participantsOf(row.id)
      const fallback = row.subject === null ? this.fallbackOf(row.id) : { text: null, truncated: false }
      items.push({
        ...this.summary(row),
        participants: participants.participants,
        participantsTruncated: participants.truncated,
        lastActivityAt: row.lastActivityAt,
        messages: sequence(row.messageCount),
        unread: this.unreadOf(row.id, input.actorId, now),
        stale: row.state === ThreadState.Open && input.staleMinutes > 0 && Date.parse(row.lastActivityAt) < cutoffMs,
        fallback: fallback.text,
        fallbackTruncated: fallback.truncated,
      })
      if (!fits({ session: session.name, threads: items, remaining: total - items.length, total })) {
        items.pop()
        break
      }
    }
    return { session: session.name, threads: items, remaining: total - items.length, total }
  }

  private identityById(teammateId: string): IdentityViewV1 {
    const row = this.tx
      .select({ sessionId: teammates.sessionId, teammateId: teammates.id, session: sessions.name, teammate: teammates.name })
      .from(teammates)
      .innerJoin(sessions, eq(sessions.id, teammates.sessionId))
      .where(eq(teammates.id, teammateId))
      .get()
    if (row === undefined) fail(OperationCode.IncompatibleResult, "missing teammate")
    return row
  }

  private summary(row: ThreadHeaderRow): ThreadSummaryV1 {
    return {
      threadId: row.id,
      ref: row.ref,
      creatorSessionId: row.creatorSessionId,
      subject: row.subject,
      state: choice(row.state, Object.values(ThreadState)),
      closedAt: row.closedAt,
      closedBy: row.closedBy === null ? null : this.identityById(row.closedBy),
      rootSender: row.rootSenderId === null ? null : this.identityById(row.rootSenderId),
    }
  }

  private recipientExists(teammateId: string): SQL {
    return exists(
      this.tx
        .select({ messageId: messageRecipients.messageId })
        .from(messageRecipients)
        .where(and(eq(messageRecipients.messageId, messages.id), eq(messageRecipients.teammateId, teammateId))),
    )
  }

  private teammateIdByName(sessionId: string, name: string): string {
    const row = this.tx
      .select({ id: teammates.id })
      .from(teammates)
      .where(and(eq(teammates.sessionId, sessionId), eq(teammates.nameKey, name.toLowerCase())))
      .get()
    if (row === undefined) fail(OperationCode.UnknownActor, `unknown teammate ${name}`)
    return row.id
  }

  private participantsOf(threadId: string): { participants: IdentityViewV1[]; truncated: boolean } {
    const rows = this.participantIds(threadId, null, PARTICIPANT_LIMIT + 1)
    return {
      participants: rows.slice(0, PARTICIPANT_LIMIT).map((id) => this.identityById(id)),
      truncated: rows.length > PARTICIPANT_LIMIT,
    }
  }

  /** A reply is owed in the thread: a reply-expected message a recipient has not followed with any message there. */
  private hasOwedReply(threadId: string): boolean {
    const pendingExpectations = this.tx
      .select({ recipientId: messageRecipients.teammateId, storeSeq: messages.storeSeq })
      .from(messages)
      .innerJoin(messageRecipients, eq(messageRecipients.messageId, messages.id))
      .where(and(eq(messages.threadId, threadId), eq(messages.replyExpected, true)))
      .all()
    return pendingExpectations.some((expectation) => {
      const followUp = this.tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.threadId, threadId),
          eq(messages.senderId, expectation.recipientId),
          gt(messages.storeSeq, expectation.storeSeq),
        ))
        .limit(1)
        .get()
      return followUp === undefined
    })
  }

  private fallbackOf(threadId: string): { text: string | null; truncated: boolean } {
    const root = this.tx.select({ id: messages.id }).from(messages).where(eq(messages.id, threadId)).get()
    if (root === undefined) return { text: null, truncated: false }
    const header = this.views.message(threadId, { header: true })
    return { text: header.preview, truncated: header.previewTruncated }
  }

  private unreadOf(threadId: string, actorId: string, now: string): number {
    const row = this.tx
      .select({ total: count() })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(and(NoticeRepository.eligibleReceipt(actorId, now), eq(messages.threadId, threadId)))
      .get()
    return sequence(row?.total ?? 0)
  }
}

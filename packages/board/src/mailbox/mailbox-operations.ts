import { createHash } from "node:crypto"
import { and, asc, count, desc, eq, gt, inArray, like, lte, max, ne, or, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import {
  BULK_LIMIT,
  MessageKind,
  MessagePriority,
  OperationCode,
  OperationError,
  ReceiptState,
  ReplyAudience,
  RequestOp,
  ThreadState,
  canonicalJson,
  makeMessageId,
} from "@ttt/core"
import type { ActorRef, BulkCursorV1, ReceiptViewV1, RegistrationV1, RequestV1, ResolvedRefsV1, ResultLookup, RetainedResultV1 } from "@ttt/core"
import { deliveries, fail, mailboxSequences, messageRecipients, messages, receipts, sequence, stamp, threads } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { DeliveryRepository } from "../repositories/delivery-repository.ts"
import { IdentityRepository } from "../repositories/identity-repository.ts"
import type { AppliedRegistration } from "../repositories/identity-repository.ts"
import { NoticeRepository } from "../repositories/notice-repository.ts"
import { ThreadRepository } from "../repositories/thread-repository.ts"
import { ViewBuilder } from "../repositories/view-builder.ts"
import { WaitRepository } from "../repositories/wait-repository.ts"
import type { WaitContext } from "../repositories/wait-repository.ts"
import { WarningRepository } from "../repositories/warning-repository.ts"
import { ResultCodec } from "./result-codec.ts"

const codec = new ResultCodec()

type Request<Op extends RequestV1["op"]> = Extract<RequestV1, { op: Op }>
type SendRequest = Request<"send" | "reply" | "broadcast">
type SendResult = Extract<RetainedResultV1, { op: "send" | "reply" | "broadcast" }>
type ReadResult = Extract<RetainedResultV1, { op: "read" }>
type CancelResult = Extract<RetainedResultV1, { op: "cancel" }>
type CancelCursor = BulkCursorV1<{ storeSeq: number; position: number }>

/** A stored operation result with the request that produced it. */
export type RetainedRecord = NonNullable<ResultLookup> & { request: RequestV1 }

/** One writer-transaction call: the scheduler owns the transaction, the clock sample and retained lookups. */
export type OperationCall = {
  tx: BoardTransaction
  now: string
  context: WaitContext | null
  registration: RegistrationV1 | null
  retained: (requestId: string) => RetainedRecord | null
}

/**
 * What one operation produced. `stored` is set only by retained operations: it is the request, with
 * registration placeholders resolved, that the scheduler records beside the result. `after` runs once the
 * result row exists, for rows that reference it.
 */
export type OperationOutcome = {
  result: RetainedResultV1
  resolved: ResolvedRefsV1 | null
  changed: boolean
  stored?: RequestV1
  after?: (() => void) | null
}

/** The domain effects of each board request, one method per `RequestOp`. Never opens or commits a transaction. */
export class MailboxOperations {
  send(call: OperationCall, request: Request<"send">): OperationOutcome {
    return this.post(call, request)
  }

  reply(call: OperationCall, request: Request<"reply">): OperationOutcome {
    return this.post(call, request)
  }

  broadcast(call: OperationCall, request: Request<"broadcast">): OperationOutcome {
    return this.post(call, request)
  }

  /** A consuming read. With a wait ID it is the linked read of that wait, which ends as arrived when nonempty. */
  read(call: OperationCall, request: Request<"read">): OperationOutcome {
    const { effective, resolved } = this.prepare(call, request)
    const waitId = effective.input.waitId
    const wait = new WaitRepository(call.tx)
    const thread = waitId === undefined ? null : wait.admitRead(effective.input.actor, waitId, WaitRepository.required(call.context))
    const result = this.consume(call, effective, thread)
    let after: (() => void) | null = null
    if (waitId !== undefined && !result.data.empty) after = () => { wait.arrived(waitId, effective.requestId) }
    new ThreadRepository(call.tx).closeIdle(call.now)
    return { result, resolved, changed: true, stored: effective, after }
  }

  /** v0.2.4 retired ack: old retained ack results still replay; a new one is refused. */
  ack(call: OperationCall, request: Request<"ack">): OperationOutcome {
    this.prepare(call, request)
    fail(OperationCode.InvalidRequest, "ack is retired; mail is settled once read")
  }

  ackAll(call: OperationCall, request: Request<"ack-all">): OperationOutcome {
    this.prepare(call, request)
    fail(OperationCode.InvalidRequest, "ack is retired; mail is settled once read")
  }

  cancel(call: OperationCall, request: Request<"cancel">): OperationOutcome {
    const { effective, resolved } = this.prepare(call, request)
    return { result: this.cancelPage(call, effective), resolved, changed: true, stored: effective }
  }

  wait(call: OperationCall, request: Request<"wait">): OperationOutcome {
    const { effective, resolved } = this.prepare(call, request)
    const opened = new WaitRepository(call.tx).open(effective, call.now, WaitRepository.required(call.context))
    return { result: opened.result, resolved, changed: true, stored: effective, after: opened.after }
  }

  waitFinish(call: OperationCall, request: Request<"wait-finish">): OperationOutcome {
    const { effective, resolved } = this.prepare(call, request)
    const data = new WaitRepository(call.tx).finish(effective, WaitRepository.required(call.context))
    return { result: { resultVersion: 1, op: RequestOp.WaitFinish, kind: "snapshot", data }, resolved, changed: true, stored: effective }
  }

  /** Live socket state, never retained: a retry re-evaluates the claim under the current connection. */
  waitClaim(call: OperationCall, request: Request<"wait-claim">): OperationOutcome {
    if (call.registration !== null) fail(OperationCode.InvalidRequest, "wait-claim names an existing actor")
    const data = new WaitRepository(call.tx).claim(request.input.actor, request.input.waitId, WaitRepository.required(call.context))
    return { result: { resultVersion: 1, op: RequestOp.WaitClaim, kind: "snapshot", data }, resolved: null, changed: true }
  }

  /** Binds the caller's pane and writes nothing else; never retained, so a retry just resolves again. */
  register(call: OperationCall, request: Request<"register">): OperationOutcome {
    if (call.registration === null) fail(OperationCode.InvalidRequest, "register needs a registration claim")
    const applied = new IdentityRepository(call.tx).applyRegistration(request, call.registration, call.now, true)
    if (applied === null) fail(OperationCode.StaleBinding)
    const actor = new ViewBuilder(call.tx).identity(applied.resolved.actor)
    return { result: { resultVersion: 1, op: RequestOp.Register, kind: "snapshot", data: { actor } }, resolved: applied.resolved, changed: applied.created }
  }

  /**
   * Never retained: a lost response retries to the same binding (`changed: false`). A claim from a pane of the
   * joined session binds that tmux session; with `--replace` the pane also moves.
   */
  join(call: OperationCall, request: Request<"join">): OperationOutcome {
    const { tx, now, registration } = call
    if (registration !== null && registration.targets.length > 0) fail(OperationCode.InvalidRequest, "join names its teammate, not a pane")
    const identities = new IdentityRepository(tx)
    const joined = identities.joinNative(request.input, now)
    const claim = registration?.actor
    let moved = false
    if (claim !== undefined) {
      moved = request.input.replace ? identities.joinPane(claim, joined.actor, now) : identities.bindJoinedSession(claim, joined.actor, now)
    }
    const changed = joined.changed || moved
    // ponytail: a lost reply loses the handoff line; the file stays in the project.
    const handoff = changed ? identities.takeHandoff(joined.actor) : null
    const data = { actor: new ViewBuilder(tx).identity(joined.actor), bindingId: joined.bindingId, changed, handoff }
    const resolved = registration === null ? null : { actor: joined.actor, targets: [] }
    return { result: { resultVersion: 1, op: RequestOp.Join, kind: "snapshot", data }, resolved, changed: changed || joined.routed }
  }

  /** Never retained: a retry finds nothing left to release (`changed: false`). */
  leave(call: OperationCall, request: Request<"leave">): OperationOutcome {
    const { applied, actor } = this.registered(call, request)
    const left = new IdentityRepository(call.tx).leave(actor, request.input.handoff, request.input.chat, call.now)
    const data = { actor: new ViewBuilder(call.tx).identity(actor), ...left }
    return { result: { resultVersion: 1, op: RequestOp.Leave, kind: "snapshot", data }, resolved: applied?.resolved ?? null, changed: left.changed }
  }

  /** Never retained: a retry renames to the same name, a no-change success. */
  rename(call: OperationCall, request: Request<"rename">): OperationOutcome {
    const { applied, actor } = this.registered(call, request)
    const views = new ViewBuilder(call.tx)
    const before = views.identity(actor)
    const changed = new IdentityRepository(call.tx).renameTeammate(actor, request.input.name)
    const data = { actor: views.identity(actor), previousName: changed ? before.teammate : null, changed }
    const result: RetainedResultV1 = { resultVersion: 1, op: RequestOp.Rename, kind: "snapshot", data }
    return { result, resolved: applied?.resolved ?? null, changed: changed || applied?.created === true }
  }

  /** Never retained: idempotent by name, so a lost response retries to `changed: false`. */
  sessionCreate(call: OperationCall, request: Request<"session-create">): OperationOutcome {
    const { registration } = call
    if (registration !== null && registration.targets.length > 0) fail(OperationCode.InvalidRequest, "only session create carries one tmux claim")
    const data = new IdentityRepository(call.tx).createSession(request.input.name, registration?.actor ?? null, call.now)
    const resolved = registration === null ? null : { actor: request.input.actor, targets: [] }
    return { result: { resultVersion: 1, op: RequestOp.SessionCreate, kind: "snapshot", data }, resolved, changed: data.changed }
  }

  /** Never retained: idempotent by name, so a lost response retries to `changed: false`. */
  sessionRename(call: OperationCall, request: Request<"session-rename">): OperationOutcome {
    if (call.registration !== null) fail(OperationCode.InvalidRequest, "only session create carries one tmux claim")
    const data = new IdentityRepository(call.tx).renameSession(request.input.from, request.input.to)
    return { result: { resultVersion: 1, op: RequestOp.SessionRename, kind: "snapshot", data }, resolved: null, changed: data.changed }
  }

  /** Never retained: a lost response loses those lines; the warning is advice, and the message still waits. */
  warnings(call: OperationCall, request: Request<"warnings">): OperationOutcome {
    const { applied, actor } = this.registered(call, request)
    const warnings = new WarningRepository(call.tx).take({ ...request.input, actor }, call.now)
    const data = { actor: new ViewBuilder(call.tx).identity(actor), warnings }
    const result: RetainedResultV1 = { resultVersion: 1, op: RequestOp.Warnings, kind: "snapshot", data }
    return { result, resolved: applied?.resolved ?? null, changed: warnings.length > 0 || applied?.created === true }
  }

  /** Never retained: title/close/reopen are idempotent, so a lost response retries to the same state. */
  threadUpdate(call: OperationCall, request: Request<"thread-update">): OperationOutcome {
    const { applied, actor } = this.registered(call, request)
    const data = new ThreadRepository(call.tx).update({ ...request.input, actor }, call.now)
    const result: RetainedResultV1 = { resultVersion: 1, op: RequestOp.ThreadUpdate, kind: "snapshot", data }
    return { result, resolved: applied?.resolved ?? null, changed: data.changed || applied?.created === true }
  }

  /** Resolve a non-retained writer's caller claim; a claim that no longer resolves is a stale binding. */
  private registered(call: OperationCall, request: RequestV1): { applied: AppliedRegistration | null; actor: ActorRef } {
    if (call.registration === null) return { applied: null, actor: request.input.actor }
    const applied = new IdentityRepository(call.tx).applyRegistration(request, call.registration, call.now, true)
    if (applied === null) fail(OperationCode.StaleBinding)
    return { applied, actor: applied.resolved.actor }
  }

  /**
   * The common start of every retained write: an ordinary reply to a closed thread has no effects (registration
   * included), placeholders resolve, the actor exists, and retired replace keys refuse.
   */
  private prepare<R extends RequestV1>(call: OperationCall, request: R): { effective: R; resolved: ResolvedRefsV1 | null } {
    const { tx, registration } = call
    if (request.op === RequestOp.Reply && request.input.reopen !== true) new ThreadRepository(tx).assertReplyOpen(request.input.inReplyTo)
    const applied = registration === null ? null : new IdentityRepository(tx).applyRegistration(request, registration, call.now, true)
    const effective = (applied?.request ?? request) as R
    new ViewBuilder(tx).identity(effective.input.actor)
    const postsWithKey = "replaceKey" in effective.input && effective.input.replaceKey !== null
    const cancelsByKey = effective.op === RequestOp.Cancel && effective.input.selection.kind === "replace"
    if (postsWithKey || cancelsByKey) fail(OperationCode.InvalidRequest, "replace keys are retired")
    return { effective, resolved: applied?.resolved ?? null }
  }

  private post(call: OperationCall, request: SendRequest): OperationOutcome {
    const { effective, resolved } = this.prepare(call, request)
    const { result, after } = this.deliver(call, effective)
    // After the message: a thread this operation just wrote to is active, so it never closes here.
    new ThreadRepository(call.tx).closeIdle(call.now)
    return { result, resolved, changed: true, stored: effective, after }
  }

  /** Writes one message, its recipients, receipts and delivery rows; a send-with-wait also opens its thread wait. */
  private deliver(call: OperationCall, request: SendRequest): { result: SendResult; after: (() => void) | null } {
    const { tx, now, context } = call
    const input = request.input
    const views = new ViewBuilder(tx)
    for (const target of input.targets) {
      try {
        views.identity(target)
      } catch(error) {
        if (error instanceof OperationError && error.code === OperationCode.UnknownActor) fail(OperationCode.UnknownTarget)
        throw error
      }
    }
    const audience = input.targets.map((target) => target.teammateId)
    const waits = new WaitRepository(tx)
    if (input.wait !== undefined) waits.admitSend(input.actor.teammateId, audience, input.wait.waitId, WaitRepository.required(context))
    const id = this.freshMessageId(tx, now)
    const threadId = request.op === RequestOp.Reply ? this.replyThread(tx, request) : this.postThread(tx, request, id, now)
    const expiresAt = input.ttlSeconds === null ? null : stamp(new Date(new Date(now).getTime() + input.ttlSeconds * 1000).toISOString())
    const upper = tx.select({ maxSeq: max(messages.storeSeq) }).from(messages).get()?.maxSeq ?? 0
    sequence(upper, 0, Number.MAX_SAFE_INTEGER - 1)
    const lastThreadSeq = tx.select({ maxSeq: max(messages.threadSeq) }).from(messages).where(eq(messages.threadId, threadId)).get()?.maxSeq ?? 0
    tx.insert(messages).values({
      id,
      threadId,
      threadSeq: lastThreadSeq + 1,
      senderId: input.actor.teammateId,
      createdAt: now,
      kind: request.op === RequestOp.Send ? MessageKind.Message : request.op,
      priority: input.priority,
      replyExpected: input.replyExpected,
      inReplyTo: request.op === RequestOp.Reply ? request.input.inReplyTo : null,
      subject: request.op === RequestOp.Reply ? null : request.input.subject,
      replaceKey: input.replaceKey,
      expiresAt,
      body: input.body,
      bodyBytes: Buffer.byteLength(input.body),
      bodySha256: createHash("sha256").update(input.body).digest("hex"),
    }).run()
    const nowMs = Date.parse(now)
    const deliveryRepo = new DeliveryRepository(tx)
    // Batches are captured before any receipt is written.
    const batches = input.targets.map((target) => (input.priority === MessagePriority.Urgent ? nowMs : deliveryRepo.deliveryBatch(target.teammateId, nowMs)))
    for (const [position, target] of input.targets.entries()) {
      const previous = tx.select().from(mailboxSequences).where(eq(mailboxSequences.teammateId, target.teammateId)).get()
      const seq = previous?.nextSeq ?? 1
      sequence(seq, 1, Number.MAX_SAFE_INTEGER - 1)
      tx.insert(mailboxSequences).values({ teammateId: target.teammateId, nextSeq: seq + 1 })
        .onConflictDoUpdate({ target: mailboxSequences.teammateId, set: { nextSeq: seq + 1 } }).run()
      tx.insert(messageRecipients).values({ messageId: id, position, teammateId: target.teammateId }).run()
      tx.insert(receipts).values({ messageId: id, recipientId: target.teammateId, state: ReceiptState.Unread, mailboxSeq: seq, enqueuedAt: now }).run()
      tx.insert(deliveries).values({ messageId: id, recipientId: target.teammateId, priority: input.priority, batchMs: batches[position]!, attempts: 0 }).run()
    }
    const data = { message: views.message(id), receipts: input.targets.map((target) => views.requiredReceipt(id, target.teammateId)), replaced: [] }
    if (input.wait === undefined) return { result: { resultVersion: 1, op: request.op, kind: "snapshot", data }, after: null }
    const waitInput = {
      requestId: request.requestId,
      actor: input.actor.teammateId,
      audience,
      threadId,
      waitId: input.wait.waitId,
      seconds: input.wait.seconds,
    }
    const opened = waits.openSend(waitInput, WaitRepository.required(context))
    return { result: { resultVersion: 1, op: request.op, kind: "snapshot", data: { ...data, wait: opened.wait } }, after: opened.after }
  }

  /** Three fresh draws, each checked inside the same serialized writer transaction. */
  private freshMessageId(tx: BoardTransaction, now: string): string {
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = makeMessageId(new Date(now))
      const usedByMessage = tx.select({ id: messages.id }).from(messages).where(eq(messages.id, candidate)).get() !== undefined
      const usedByThread = tx.select({ id: threads.id }).from(threads).where(eq(threads.id, candidate)).get() !== undefined
      if (!usedByMessage && !usedByThread) return candidate
    }
    fail(OperationCode.InvalidRequest, "message ID collision")
  }

  /** The parent's thread, after checking that the client's resolved audience still matches the reply audience. */
  private replyThread(tx: BoardTransaction, request: Request<"reply">): string {
    const { input } = request
    const threadRepository = new ThreadRepository(tx)
    const parent = tx.select({ threadId: messages.threadId, sender: messages.senderId }).from(messages).where(eq(messages.id, input.inReplyTo)).get()
    if (parent === undefined) fail(OperationCode.UnknownMessage)
    if (input.reopen === true) threadRepository.reopenForReply(parent.threadId, input.actor.teammateId)
    else threadRepository.assertReplyOpen(input.inReplyTo)
    let wanted: string[]
    switch (input.audience) {
      case ReplyAudience.Sender:
        wanted = [parent.sender]
        break
      case ReplyAudience.Receiver:
      case ReplyAudience.Both: {
        const recipients = tx
          .select({ id: messageRecipients.teammateId })
          .from(messageRecipients)
          .where(and(eq(messageRecipients.messageId, input.inReplyTo), ne(messageRecipients.teammateId, input.actor.teammateId)))
          .orderBy(asc(messageRecipients.position))
          .limit(input.targets.length + 1)
          .all()
          .map((row) => row.id)
        wanted = input.audience === ReplyAudience.Both ? [parent.sender, ...recipients] : recipients
        break
      }
      case ReplyAudience.Thread:
        wanted = threadRepository.participantIds(parent.threadId, input.actor.teammateId, input.targets.length + 1)
        break
      case "explicit": {
        // A chosen subset of the thread's participants, in the caller's order.
        const members = new Set(threadRepository.participantIds(parent.threadId, input.actor.teammateId, Number.MAX_SAFE_INTEGER))
        wanted = input.targets.map((target) => target.teammateId)
        if (wanted.some((target) => !members.has(target))) fail(OperationCode.NotParticipant, "a --to name is not in this thread")
        break
      }
    }
    wanted = [...new Set(wanted)].filter((target) => target !== input.actor.teammateId)
    if (canonicalJson(wanted) !== canonicalJson(input.targets.map((target) => target.teammateId))) fail(OperationCode.StaleTarget)
    return parent.threadId
  }

  /** The thread a send or broadcast posts to: a named or reused one, else a new thread rooted at `id`. */
  private postThread(tx: BoardTransaction, request: Request<"send" | "broadcast">, id: string, now: string): string {
    const { input } = request
    const threadRepository = new ThreadRepository(tx)
    const audience = input.targets.map((target) => target.teammateId)
    const chosen = input.thread === "reuse" ? threadRepository.reusable(input.actor.teammateId, audience) : input.thread ?? null
    if (chosen !== null && input.thread !== "reuse") {
      if (threadRepository.read(chosen).state === ThreadState.Closed) fail(OperationCode.ThreadClosed)
      if (!threadRepository.isParticipant(chosen, input.actor.teammateId)) fail(OperationCode.NotParticipant)
    }
    if (chosen !== null) return chosen
    const day = now.slice(0, 10).replaceAll("-", "")
    const lastRefRow = tx
      .select({ maxRefSeq: sql<number>`coalesce(max(cast(substr(${threads.ref}, 11) as integer)), 0)` })
      .from(threads)
      .where(like(threads.ref, `T${day}-%`))
      .get()
    const lastRef = lastRefRow?.maxRefSeq ?? 0
    tx.insert(threads).values({
      id,
      creatorSessionId: input.actor.sessionId,
      subject: input.subject,
      createdAt: now,
      rootSenderId: input.actor.teammateId,
      ref: `T${day}-${String(lastRef + 1)}`,
    }).run()
    return id
  }

  /** `thread` scopes a linked thread-wait read; it filters before `max`, so older unrelated mail never hides a reply. */
  private consume(call: OperationCall, request: Request<"read">, thread: string | null): ReadResult {
    const { tx, now } = call
    const { input } = request
    const views = new ViewBuilder(tx)
    const scopeConditions: SQL[] = [NoticeRepository.eligibleReceipt(input.actor.teammateId, now)]
    if (input.only !== null) scopeConditions.push(input.only.length === 0 ? sql`0` : inArray(messages.id, input.only))
    if (thread !== null) scopeConditions.push(eq(messages.threadId, thread))
    const whereScope = and(...scopeConditions)

    const totalRow = tx.select({ total: count() }).from(receipts).innerJoin(messages, eq(messages.id, receipts.messageId)).where(whereScope).get()
    const total = sequence(totalRow?.total ?? 0)
    const cancelledRow = tx
      .select({ total: count() })
      .from(receipts)
      .where(and(eq(receipts.recipientId, input.actor.teammateId), eq(receipts.state, ReceiptState.Cancelled)))
      .get()
    const cancelled = sequence(cancelledRow?.total ?? 0)

    const orderDirection = input.latest ? desc : asc
    const mailboxOrder = sql`coalesce(${receipts.mailboxSeq}, 0)`
    const ids = tx
      .select({ id: messages.id })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(whereScope)
      .orderBy(orderDirection(messages.createdAt), orderDirection(mailboxOrder), orderDirection(messages.id))
      .limit(input.max)
      .all()
    const actor = views.identity(input.actor)
    const resultOf = (selected: ReadResult["data"]["items"]): ReadResult => ({
      resultVersion: 1,
      op: RequestOp.Read,
      kind: selected.some((item) => item.message.body.kind === "reference") ? "body-refs" : "snapshot",
      data: {
        actor,
        items: input.latest ? [...selected].reverse() : selected,
        empty: selected.length === 0,
        remaining: total - selected.length,
        cancelled,
        selection: input.latest ? "latest" : "oldest",
      },
    })
    let items: ReadResult["data"]["items"] = []
    for (const { id } of ids) {
      const receipt: ReceiptViewV1 = { ...views.requiredReceipt(id, input.actor.teammateId), state: ReceiptState.Read, readAt: now, readBy: input.audit }
      let item = { message: views.message(id), receipt }
      if (items.length > 0 && item.message.body.kind === "reference") break
      if (!codec.fits(resultOf([...items, item]), request.incarnation, request.requestId)) {
        if (items.length > 0) break
        item = { message: views.message(id, { reference: true }), receipt }
        codec.requireFit(resultOf([item]), request.incarnation, request.requestId)
      }
      items = [...items, item]
    }
    const selected = resultOf(items)
    codec.requireFit(selected, request.incarnation, request.requestId)
    for (const item of items) {
      tx.update(receipts)
        .set({ state: ReceiptState.Read, readAt: now, readBySession: input.audit?.session ?? null, readByWindow: input.audit?.window ?? null })
        .where(and(eq(receipts.messageId, item.message.messageId), eq(receipts.recipientId, input.actor.teammateId)))
        .run()
    }
    return selected
  }

  /** One bounded page of a cancel; a continuation names the previous page and resumes from its cursor. */
  private cancelPage(call: OperationCall, request: Request<"cancel">): CancelResult {
    const { tx, now } = call
    const views = new ViewBuilder(tx)
    const actor = views.identity(request.input.actor)
    const { upper, after, root } = this.cancelStart(call, request)
    const selection = request.input.selection
    if (selection.kind !== "ids") fail(OperationCode.InvalidRequest, "replace keys are retired")
    // Short IDs resolve to stored ones; the result names stored IDs.
    const threadRepository = new ThreadRepository(tx)
    const ids = selection.messageIds.map((id) => threadRepository.storedId(id) ?? fail(OperationCode.UnknownMessage))
    for (const id of ids) {
      const message = tx.select({ sender: messages.senderId }).from(messages).where(eq(messages.id, id)).get()
      if (message === undefined) fail(OperationCode.UnknownMessage)
      if (message.sender !== actor.teammateId) fail(OperationCode.NotSender)
    }
    const rows = tx
      .select({ id: messages.id, seq: messages.storeSeq, position: messageRecipients.position, recipient: messageRecipients.teammateId })
      .from(messages)
      .innerJoin(messageRecipients, eq(messageRecipients.messageId, messages.id))
      .where(and(
        eq(messages.senderId, actor.teammateId),
        inArray(messages.id, ids),
        lte(messages.storeSeq, upper),
        or(
          gt(messages.storeSeq, after.storeSeq),
          and(eq(messages.storeSeq, after.storeSeq), gt(messageRecipients.position, after.position)),
        ),
      ))
      .orderBy(asc(messages.storeSeq), asc(messageRecipients.position))
      .limit(BULK_LIMIT + 1)
      .all()
    const selected: CancelResult["data"]["items"] = []
    let cursor: CancelCursor | null = null
    for (const [index, row] of rows.slice(0, BULK_LIMIT).entries()) {
      const before = views.receipt(row.id, row.recipient)
      let state: CancelResult["data"]["items"][number]["state"] = "missing"
      if (before !== null) state = before.state === ReceiptState.Unread ? "cancelled" : before.state
      const item = { messageId: row.id, recipientId: row.recipient, state, changed: before?.state === ReceiptState.Unread }
      const next = index + 1 < rows.length
        ? { rootRequestId: root, upper, after: { storeSeq: sequence(row.seq, 1, upper), position: sequence(row.position) } }
        : null
      const candidate: CancelResult = { resultVersion: 1, op: RequestOp.Cancel, kind: "snapshot", data: { actor, items: [...selected, item], cursor: next } }
      if (!codec.fits(candidate, request.incarnation, request.requestId, true)) {
        if (selected.length === 0) fail(OperationCode.ResultTooLarge)
        break
      }
      selected.push(item)
      cursor = next
    }
    const result: CancelResult = { resultVersion: 1, op: RequestOp.Cancel, kind: "snapshot", data: { actor, items: selected, cursor } }
    codec.requireFit(result, request.incarnation, request.requestId, true)
    const audit = request.input.audit
    for (const item of selected) {
      if (!item.changed) continue
      tx.update(receipts)
        .set({ state: ReceiptState.Cancelled, cancelledAt: now, cancelledBySession: audit?.session ?? null, cancelledByWindow: audit?.window ?? null })
        .where(and(eq(receipts.messageId, item.messageId), eq(receipts.recipientId, item.recipientId)))
        .run()
    }
    return result
  }

  /** The page bounds: a first page snapshots the store sequence; a continuation inherits its predecessor's cursor. */
  private cancelStart(call: OperationCall, request: Request<"cancel">): { upper: number; after: CancelCursor["after"]; root: string } {
    const previousId = request.input.previousRequestId
    if (previousId === null) {
      const upper = sequence(call.tx.select({ maxSeq: max(messages.storeSeq) }).from(messages).get()?.maxSeq ?? 0)
      return { upper, after: { storeSeq: 0, position: 0 }, root: request.requestId }
    }
    const previous = call.retained(previousId)
    if (previous === null || previous.request.op !== request.op || previous.result.op !== RequestOp.Cancel) fail(OperationCode.InvalidContinuation)
    const comparable = (value: RequestV1): string => canonicalJson({ ...value, requestId: null, input: { ...value.input, previousRequestId: null } })
    const cursor = previous.result.data.cursor
    if (comparable(previous.request) !== comparable(request) || cursor === null) fail(OperationCode.InvalidContinuation)
    if (previous.nextRequestId !== null) fail(OperationCode.ContinuationConflict)
    return { upper: cursor.upper, after: cursor.after, root: cursor.rootRequestId }
  }
}

import { createHash } from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import type { BoardDatabase, BoardTransaction } from "../database.ts"
import { makeMessageId } from "../model.ts"
import { deliveries, mailboxSequences, messageRecipients, messages, operationResultBodies, operationResults, receipts, storeMeta, threads } from "../schema.ts"
import {
  BULK_LIMIT, CHUNK_LIMIT, FRAME_UUID, RESULT_LIMIT, OperationCode, OperationError, canonicalJson, digest, fail, messageId, parseClaimedRequest, parseRequest, sequence, stamp, uuid,
} from "./boundary.ts"
import type { AuditV1, BodyReferenceV1, BulkCursorV1, OperationReply, ReceiptViewV1, RegistrationV1, RequestV1, ResultLookup, RetainedResultV1 } from "./boundary.ts"
import { applyRegistration, bindJoinedSession, createSession, joinNative, joinPane, leaveTeammate, refsOf, renameBoardSession, renameTeammate, takeHandoff } from "./identities.ts"
import { decodeResult } from "./results.ts"
import { admitRead, admitSendWait, arrived, claimWait, finishWait, openWait, required, sendWait } from "./waits.ts"
import type { WaitContext } from "./waits.ts"
import { bodyReferences, bodySlice, fitResult, fitsResult, identity, messageView, receiptView, verifyBody } from "./views.ts"
import { delivery, deliveryBatch, eligibleReceipt, settleExpired } from "./notices.ts"
import { wakeWarnings } from "./warnings.ts"
import type { DeliveryJob, DeliveryResult } from "./notices.ts"
import { ackable, owesReply, parseQuery, querySnapshot } from "./queries.ts"
import type { ObservedResultV1 } from "./queries.ts"
import { assertReplyThreadOpen, reopenForReply, updateThread } from "./threads.ts"

type SendRequest = Extract<RequestV1, { op: "send" | "reply" | "broadcast" }>
type ReadRequest = Extract<RequestV1, { op: "read" }>
type AckRequest = Extract<RequestV1, { op: "ack" }>
type BulkRequest = Extract<RequestV1, { op: "ack-all" | "cancel" }>
type SendResult = Extract<RetainedResultV1, { op: "send" | "reply" | "broadcast" }>
type ReadResult = Extract<RetainedResultV1, { op: "read" }>
type AckAllResult = Extract<RetainedResultV1, { op: "ack-all" }>
type CancelResult = Extract<RetainedResultV1, { op: "cancel" }>

function idList(ids: readonly string[]): SQL {
  return sql`select value from json_each(${JSON.stringify(ids)})`
}

function currentIncarnation(tx: BoardTransaction, incarnation: string): void {
  if (tx.select({ incarnation: storeMeta.incarnation }).from(storeMeta).where(eq(storeMeta.id, 1)).get()?.incarnation !== incarnation) fail(OperationCode.IncarnationMismatch)
}

function requiredReceipt(tx: BoardTransaction, id: string, recipient: string): ReceiptViewV1 {
  const found = receiptView(tx, id, recipient)
  if (found === null) fail(OperationCode.NotRecipient)
  return found
}

function acknowledge(receipt: ReceiptViewV1, now: string, note: string | null, audit: AuditV1): ReceiptViewV1 {
  if (receipt.state === "acked") return receipt
  return { ...receipt, state: "acked", readAt: receipt.readAt ?? now, ackedAt: now, ackedBy: audit, ackNote: note }
}

function saveAck(tx: BoardTransaction, receipt: ReceiptViewV1): void {
  tx.update(receipts).set({ state: receipt.state, readAt: receipt.readAt, ackedAt: receipt.ackedAt,
    ackNote: receipt.ackNote, ackedBySession: receipt.ackedBy?.session ?? null, ackedByWindow: receipt.ackedBy?.window ?? null })
    .where(and(eq(receipts.messageId, receipt.messageId), eq(receipts.recipientId, receipt.recipientId))).run()
}

/** One operation owner holds its database/config; all effects and original results share its transaction. */
export class MailboxOperations {
  private readonly db: BoardDatabase
  private readonly configRevision: string

  constructor(db: BoardDatabase, options: { configRevision: string }) {
    this.db = db
    this.configRevision = digest(options.configRevision)
  }

  /** `context` is daemon-stamped connection/clock evidence; wait operations refuse without it. */
  execute(value: unknown, now: string = new Date().toISOString(), context: WaitContext | null = null): OperationReply {
    const claimed = parseClaimedRequest(value)
    const time = stamp(now)
    return this.db.write<OperationReply>((tx) => {
      const request = claimed.request
      currentIncarnation(tx, request.incarnation)
      if (request.op === "wait-claim") {
        // Live socket state, never retained: a retry re-evaluates the claim under the current connection.
        if (claimed.registration !== null) fail(OperationCode.InvalidRequest, "wait-claim names an existing actor")
        if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
        const data = claimWait(tx, request.input.actor, request.input.waitId, required(context))
        const result: RetainedResultV1 = { resultVersion: 1, op: "wait-claim", kind: "snapshot", data }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: null }, changed: true }
      }
      if (request.op === "register") {
        // Binds the caller's pane and writes nothing else; never retained, so a retry just resolves again.
        if (claimed.registration === null) fail(OperationCode.InvalidRequest, "register needs a registration claim")
        if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
        const applied = applyRegistration(tx, request, claimed.registration, time, true)
        if (applied === null) fail(OperationCode.StaleBinding)
        const result: RetainedResultV1 = { resultVersion: 1, op: "register", kind: "snapshot", data: { actor: identity(tx, applied.resolved.actor) } }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: applied.resolved }, changed: applied.created }
      }
      if (request.op === "join") {
        // Never retained: a lost response retries to the same binding (`changed: false`).
        // A claim from a pane of the joined session binds that tmux session; with `--replace` the pane also moves.
        if (claimed.registration !== null && claimed.registration.targets.length > 0) fail(OperationCode.InvalidRequest, "join names its teammate, not a pane")
        if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
        const joined = joinNative(tx, request.input, time)
        const claim = claimed.registration?.actor
        const moved = claim !== undefined && (request.input.replace ? joinPane(tx, claim, joined.actor, time) : bindJoinedSession(tx, claim, joined.actor, time))
        // ponytail: a lost reply loses the handoff line; the file stays in the project.
        const handoff = joined.changed || moved ? takeHandoff(tx, joined.actor) : null
        const result: RetainedResultV1 = { resultVersion: 1, op: "join", kind: "snapshot",
          data: { actor: identity(tx, joined.actor), bindingId: joined.bindingId, changed: joined.changed || moved, handoff } }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null,
          resolved: claimed.registration === null ? null : { actor: joined.actor, targets: [] } }, changed: joined.changed || joined.routed || moved }
      }
      if (request.op === "leave") {
        // Never retained: a retry finds nothing left to release (`changed: false`).
        const { applied, actor } = this.registered(tx, request, claimed.registration, time)
        const left = leaveTeammate(tx, actor, request.input.handoff, request.input.chat)
        const result: RetainedResultV1 = { resultVersion: 1, op: "leave", kind: "snapshot", data: { actor: identity(tx, actor), ...left } }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: applied?.resolved ?? null },
          changed: left.changed }
      }
      if (request.op === "rename") {
        // Never retained (no operation_results vocabulary entry): a retry renames to the same name, a no-change success.
        const { applied, actor } = this.registered(tx, request, claimed.registration, time)
        const before = identity(tx, actor)
        const changed = renameTeammate(tx, actor, request.input.name)
        const result: RetainedResultV1 = { resultVersion: 1, op: "rename", kind: "snapshot",
          data: { actor: identity(tx, actor), previousName: changed ? before.teammate : null, changed } }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: applied?.resolved ?? null },
          changed: changed || applied?.created === true }
      }
      if (request.op === "session-create" || request.op === "session-rename") {
        // Never retained: both are idempotent by name, so a lost response retries to `changed: false`.
        if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
        if (claimed.registration !== null && (request.op === "session-rename" || claimed.registration.targets.length > 0)) fail(OperationCode.InvalidRequest, "only session create carries one tmux claim")
        const result: RetainedResultV1 = request.op === "session-create"
          ? { resultVersion: 1, op: "session-create", kind: "snapshot", data: createSession(tx, request.input.name, claimed.registration?.actor ?? null, time) }
          : { resultVersion: 1, op: "session-rename", kind: "snapshot", data: renameBoardSession(tx, request.input.from, request.input.to) }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null,
          resolved: claimed.registration === null ? null : { actor: request.input.actor, targets: [] } }, changed: result.data.changed }
      }
      if (request.op === "warnings") {
        // Never retained: a lost response loses those lines; the warning is advice, and the message still waits.
        const { applied, actor } = this.registered(tx, request, claimed.registration, time)
        const warnings = wakeWarnings(tx, { ...request.input, actor }, time)
        const result: RetainedResultV1 = { resultVersion: 1, op: "warnings", kind: "snapshot", data: { actor: identity(tx, actor), warnings } }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: applied?.resolved ?? null },
          changed: warnings.length > 0 || applied?.created === true }
      }
      if (request.op === "thread-update") {
        // Never retained: title/close/reopen are idempotent, so a lost response retries to the same state.
        const { applied, actor } = this.registered(tx, request, claimed.registration, time)
        const data = updateThread(tx, { ...request.input, actor }, time)
        const result: RetainedResultV1 = { resultVersion: 1, op: "thread-update", kind: "snapshot", data }
        return { value: { outcome: "committed" as const, result, resultText: canonicalJson(result), nextRequestId: null, resolved: applied?.resolved ?? null },
          changed: data.changed || applied?.created === true }
      }
      const saved = this.retained(tx, request.requestId, request.incarnation)
      if (saved !== null) {
        if (claimed.registration === null) {
          if (canonicalJson(saved.request) !== canonicalJson(request)) fail(OperationCode.RequestKeyConflict)
          return { value: { outcome: "replay" as const, result: saved.result, resultText: saved.resultText, nextRequestId: saved.nextRequestId, resolved: null }, changed: false }
        }
        const replay = applyRegistration(tx, request, claimed.registration, time, false)
        if (replay === null) fail(OperationCode.StaleBinding)
        if (canonicalJson(saved.request) !== canonicalJson(replay.request)) fail(OperationCode.RequestKeyConflict)
        return { value: { outcome: "replay" as const, result: saved.result, resultText: saved.resultText, nextRequestId: saved.nextRequestId, resolved: replay.resolved }, changed: false }
      }
      if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
      // An ordinary reply to a closed thread has no effects, including registration.
      if (request.op === "reply" && request.input.reopen !== true) assertReplyThreadOpen(tx, request.input.inReplyTo)
      const applied = claimed.registration === null ? null : applyRegistration(tx, request, claimed.registration, time, true)
      const effective = applied?.request ?? request
      identity(tx, effective.input.actor)
      let result: RetainedResultV1
      // Wait rows reference this operation's retained result, so they are written after it.
      let after: (() => void) | null = null
      switch (effective.op) {
        case "send": case "reply": case "broadcast": ({ result, after } = this.send(tx, effective, time, context)); break
        case "read": {
          const waitId = effective.input.waitId
          const thread = waitId === undefined ? null : admitRead(tx, effective.input.actor, waitId, required(context))
          result = this.consume(tx, effective, time, thread)
          if (waitId !== undefined && !result.data.empty) after = () => { arrived(tx, waitId, effective.requestId) }
          break
        }
        case "ack": result = this.ack(tx, effective, time); break
        case "ack-all": case "cancel": result = this.bulk(tx, effective, time); break
        case "wait": ({ result, after } = openWait(tx, effective, time, required(context))); break
        case "wait-finish": result = { resultVersion: 1, op: "wait-finish", kind: "snapshot", data: finishWait(tx, effective, required(context)) }; break
        case "wait-claim": case "register": case "join": case "leave": case "rename": case "session-create": case "session-rename": case "warnings": case "thread-update": fail(OperationCode.InvalidRequest, "operation is never retained")
      }
      fitResult(result, effective.incarnation, effective.requestId, effective.op === "ack-all" || effective.op === "cancel")
      // Decode our own output too: no invalid result may become a durable replay obligation.
      decodeResult(result, effective, time)
      const resultText = canonicalJson(result)
      tx.insert(operationResults).values({ requestId: effective.requestId, incarnation: effective.incarnation,
        op: effective.op, actorId: effective.input.actor.teammateId, inputVersion: 1, resultVersion: 1,
        request: canonicalJson(effective), result: resultText, committedAt: time,
        previousRequestId: effective.op === "ack-all" || effective.op === "cancel" ? effective.input.previousRequestId : null }).run()
      for (const [position, ref] of bodyReferences(result).entries()) {
        verifyBody(tx, ref)
        tx.insert(operationResultBodies).values({ requestId: effective.requestId, position, messageId: ref.messageId }).run()
      }
      after?.()
      return { value: { outcome: "committed" as const, result, resultText, nextRequestId: null, resolved: applied?.resolved ?? null }, changed: true }
    })
  }

  /** Resolve a non-retained writer's caller claim; both rename and thread-update share this one step. */
  private registered(tx: BoardTransaction, request: RequestV1, registration: RegistrationV1 | null, now: string): { applied: ReturnType<typeof applyRegistration>; actor: RequestV1["input"]["actor"] } {
    if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
    const applied = registration === null ? null : applyRegistration(tx, request, registration, now, true)
    if (registration !== null && applied === null) fail(OperationCode.StaleBinding)
    return { applied, actor: applied?.resolved.actor ?? request.input.actor }
  }

  lookup(requestId: string, incarnation: string): ResultLookup {
    uuid(requestId)
    uuid(incarnation)
    return this.db.read((tx) => {
      currentIncarnation(tx, incarnation)
      const saved = this.retained(tx, requestId, incarnation)
      return saved === null ? null : { result: saved.result, resultText: saved.resultText, nextRequestId: saved.nextRequestId, resolved: refsOf(saved.request) }
    })
  }

  /** With a daemon context, `now` is its wall sample: expiry and live-wait cover share one clock reading. */
  query(value: unknown, now: string = new Date().toISOString(), context: WaitContext | null = null): ObservedResultV1 {
    const query = parseQuery(value)
    const time = stamp(context === null ? now : new Date(context.clock.wallMs).toISOString())
    return this.db.read((tx) => {
      currentIncarnation(tx, query.incarnation)
      return querySnapshot(tx, query, time, context)
    })
  }

  bodyChunk(reference: BodyReferenceV1, offset: number, maxBytes: number = CHUNK_LIMIT): Uint8Array {
    messageId(reference.messageId)
    sequence(reference.bytes)
    digest(reference.sha256)
    return this.db.read((tx) => bodySlice(tx, reference, offset, maxBytes))
  }

  /** Daemon-scheduler work on the writer: claim, finish or reset active-delivery attempts. */
  delivery(job: DeliveryJob, context: WaitContext): DeliveryResult {
    return this.db.write((tx) => { const { result, changed } = delivery(tx, job, context); return { value: result, changed } })
  }

  /** Scheduler-owned settlement, separate from observation/consumption and bounded to 100 receipts. */
  settleExpired(now: string = new Date().toISOString()): number {
    const time = stamp(now)
    return this.db.write((tx) => { const settled = settleExpired(tx, time); return { value: settled, changed: settled > 0 } })
  }

  private retained(tx: BoardTransaction, id: string, incarnation: string): (NonNullable<ResultLookup> & { request: RequestV1 }) | null {
    const row = tx.select().from(operationResults).where(eq(operationResults.requestId, id)).get()
    if (row === undefined) return null
    try {
      const request = parseRequest(row.request)
      if (row.incarnation !== incarnation || request.incarnation !== incarnation || request.requestId !== id || row.op !== request.op
        || row.actorId !== request.input.actor.teammateId || row.inputVersion !== 1 || row.resultVersion !== 1 || canonicalJson(request) !== row.request
        || row.previousRequestId !== (request.op === "ack-all" || request.op === "cancel" ? request.input.previousRequestId : null)) fail(OperationCode.IncompatibleResult)
      const result = decodeResult(row.result, request, stamp(row.committedAt))
      if (canonicalJson(result) !== row.result) fail(OperationCode.IncompatibleResult)
      const references = bodyReferences(result)
      const pins = tx.select().from(operationResultBodies).where(eq(operationResultBodies.requestId, id)).orderBy(operationResultBodies.position).all()
      if (references.length !== pins.length || pins.some((pin, i) => pin.position !== i || pin.messageId !== references[i]?.messageId)) fail(OperationCode.IncompatibleResult, "body pins mismatch")
      for (const reference of references) verifyBody(tx, reference)
      fitResult(result, incarnation, id, request.op === "ack-all" || request.op === "cancel")
      const next = tx.select({ id: operationResults.requestId }).from(operationResults).where(eq(operationResults.previousRequestId, id)).get()
      return { request, result, resultText: row.result, nextRequestId: next?.id ?? null, resolved: refsOf(request) }
    } catch(error) {
      if (error instanceof OperationError && error.code === OperationCode.IncompatibleResult) throw error
      throw new OperationError(OperationCode.IncompatibleResult, "invalid retained operation", { cause: error })
    }
  }

  private send(tx: BoardTransaction, request: SendRequest, now: string, context: WaitContext | null): { result: SendResult; after: (() => void) | null } {
    const input = request.input
    for (const target of input.targets) {
      try { identity(tx, target) } catch(error) {
        if (error instanceof OperationError && error.code === OperationCode.UnknownActor) fail(OperationCode.UnknownTarget)
        throw error
      }
    }
    const audience = input.targets.map((target) => target.teammateId)
    if (input.wait !== undefined) admitSendWait(tx, input.actor.teammateId, audience, input.wait.waitId, required(context))
    let threadId: string
    let id: string | undefined
    // Three fresh draws, each checked inside the same serialized writer transaction.
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = makeMessageId(new Date(now))
      if (tx.select({ id: messages.id }).from(messages).where(eq(messages.id, candidate)).get() === undefined
        && tx.select({ id: threads.id }).from(threads).where(eq(threads.id, candidate)).get() === undefined) { id = candidate; break }
    }
    if (id === undefined) fail(OperationCode.InvalidRequest, "message ID collision")
    if (request.op === "reply") {
      const parent = tx.select({ threadId: messages.threadId, sender: messages.senderId }).from(messages).where(eq(messages.id, request.input.inReplyTo)).get()
      if (parent === undefined) fail(OperationCode.UnknownMessage)
      threadId = parent.threadId
      if (request.input.reopen === true) reopenForReply(tx, threadId, input.actor.teammateId)
      else assertReplyThreadOpen(tx, request.input.inReplyTo)
      let wanted: string[]
      switch (request.input.audience) {
        case "sender": wanted = [parent.sender]; break
        case "receiver": case "both": {
          const recipients = tx.select({ id: messageRecipients.teammateId }).from(messageRecipients)
            .where(and(eq(messageRecipients.messageId, request.input.inReplyTo), sql`${messageRecipients.teammateId} <> ${input.actor.teammateId}`))
            .orderBy(messageRecipients.position).limit(input.targets.length + 1).all().map((r) => r.id)
          wanted = request.input.audience === "both" ? [parent.sender, ...recipients] : recipients
          break
        }
        case "thread": {
          const participants = tx.all<{ id: string }>(sql`select id from (select id,seq,pos,
            row_number() over (partition by id order by seq,pos) as occurrence from (
            select m.sender_id as id,m.store_seq as seq,-1 as pos from messages m where m.thread_id=${threadId}
            union all select a.teammate_id as id,m.store_seq as seq,a.position as pos from messages m
            join message_recipients a on a.message_id=m.id where m.thread_id=${threadId}))
            where occurrence=1 and id<>${input.actor.teammateId} order by seq,pos limit ${input.targets.length + 1}`)
          wanted = participants.map((p) => p.id)
          break
        }
      }
      wanted = [...new Set(wanted)].filter((target) => target !== input.actor.teammateId)
      if (canonicalJson(wanted) !== canonicalJson(input.targets.map((target) => target.teammateId))) fail(OperationCode.StaleTarget)
    } else {
      threadId = id
      tx.insert(threads).values({ id, creatorSessionId: input.actor.sessionId, subject: request.input.subject, createdAt: now,
        rootSenderId: input.actor.teammateId }).run()
    }
    const expiresAt = input.ttlSeconds === null ? null : stamp(new Date(new Date(now).getTime() + input.ttlSeconds * 1000).toISOString())
    const upper = tx.get<{ n: number }>(sql`select coalesce(max(store_seq),0) as n from messages`)?.n ?? 0
    sequence(upper, 0, Number.MAX_SAFE_INTEGER - 1)
    tx.insert(messages).values({ id, threadId, senderId: input.actor.teammateId, createdAt: now,
      kind: request.op === "send" ? "message" : request.op, priority: input.priority, replyExpected: input.replyExpected,
      inReplyTo: request.op === "reply" ? request.input.inReplyTo : null,
      subject: request.op === "reply" ? null : request.input.subject, replaceKey: input.replaceKey, expiresAt,
      body: input.body, bodyBytes: Buffer.byteLength(input.body), bodySha256: createHash("sha256").update(input.body).digest("hex") }).run()
    // Even with no surrounding result metadata, more references than this cannot fit the wire cap.
    const referenceFloor = Buffer.byteLength(canonicalJson({ messageId: "ttt-00000000-000000-00000000", recipientId: FRAME_UUID }))
    const replacementLimit = Math.floor(RESULT_LIMIT / referenceFloor)
    const replaced: SendResult["data"]["replaced"] = input.replaceKey === null ? [] : tx.all<{ messageId: string; recipientId: string }>(sql`
      select m.id as messageId,r.recipient_id as recipientId from messages m join receipts r on r.message_id=m.id
      join message_recipients a on a.message_id=m.id and a.teammate_id=r.recipient_id
      where m.sender_id=${input.actor.teammateId} and m.replace_key=${input.replaceKey} and m.id<>${id}
      and r.recipient_id in (${idList(input.targets.map((target) => target.teammateId))}) and r.state='unread'
      and (m.expires_at is null or m.expires_at>${now}) order by m.store_seq,a.position limit ${replacementLimit + 1}`)
    if (replaced.length > replacementLimit) fail(OperationCode.ResultTooLarge)
    // Active-delivery batches are captured before replacement supersedes an older pending receipt.
    const nowMs = Date.parse(now)
    const batches = input.targets.map((target) => input.priority === "urgent" ? nowMs : deliveryBatch(tx, target.teammateId, nowMs))
    for (const old of replaced) tx.update(receipts).set({ state: "superseded", supersededAt: now, supersededBy: id })
      .where(and(eq(receipts.messageId, old.messageId), eq(receipts.recipientId, old.recipientId))).run()
    for (const [position, target] of input.targets.entries()) {
      const previous = tx.select().from(mailboxSequences).where(eq(mailboxSequences.teammateId, target.teammateId)).get()
      const seq = previous?.nextSeq ?? 1
      sequence(seq, 1, Number.MAX_SAFE_INTEGER - 1)
      tx.insert(mailboxSequences).values({ teammateId: target.teammateId, nextSeq: seq + 1 })
        .onConflictDoUpdate({ target: mailboxSequences.teammateId, set: { nextSeq: seq + 1 } }).run()
      tx.insert(messageRecipients).values({ messageId: id, position, teammateId: target.teammateId }).run()
      tx.insert(receipts).values({ messageId: id, recipientId: target.teammateId, state: "unread", mailboxSeq: seq, enqueuedAt: now }).run()
      tx.insert(deliveries).values({ messageId: id, recipientId: target.teammateId, priority: input.priority, batchMs: batches[position]!, attempts: 0 }).run()
    }
    const data = { message: messageView(tx, id), receipts: input.targets.map((target) => requiredReceipt(tx, id, target.teammateId)), replaced }
    if (input.wait === undefined) return { result: { resultVersion: 1, op: request.op, kind: "snapshot", data }, after: null }
    const opened = sendWait(tx, { requestId: request.requestId, actor: input.actor.teammateId, audience, threadId, waitId: input.wait.waitId, seconds: input.wait.seconds }, required(context))
    return { result: { resultVersion: 1, op: request.op, kind: "snapshot", data: { ...data, wait: opened.wait } }, after: opened.after }
  }

  /** `thread` scopes a linked thread-wait read; it filters before `max`, so older unrelated mail never hides a reply. */
  private consume(tx: BoardTransaction, request: ReadRequest, now: string, thread: string | null): ReadResult {
    const { input } = request
    const only = input.only === null ? sql`1` : input.only.length === 0 ? sql`0` : sql`m.id in (${idList(input.only)})`
    const filter = thread === null ? only : sql`${only} and m.thread_id=${thread}`
    const eligible = sql`${eligibleReceipt(input.actor.teammateId, now)} and ${filter}`
    const total = sequence(tx.get<{ n: number }>(sql`select count(*) as n from receipts r join messages m on m.id=r.message_id where ${eligible}`)?.n ?? 0)
    const cancelled = sequence(tx.get<{ n: number }>(sql`select count(*) as n from receipts where recipient_id=${input.actor.teammateId} and state='cancelled'`)?.n ?? 0)
    const direction = sql.raw(input.latest ? "desc" : "asc")
    const ids = tx.all<{ id: string }>(sql`select m.id from receipts r join messages m on m.id=r.message_id where ${eligible}
      order by m.created_at ${direction},coalesce(r.mailbox_seq,0) ${direction},m.id ${direction} limit ${input.max}`)
    const actor = identity(tx, input.actor)
    let items: ReadResult["data"]["items"] = []
    const result = (selected: ReadResult["data"]["items"]): ReadResult => ({ resultVersion: 1, op: "read",
      kind: selected.some((item) => item.message.body.kind === "reference") ? "body-refs" : "snapshot",
      data: { actor, items: input.latest ? [...selected].reverse() : selected, empty: selected.length === 0, remaining: total - selected.length, cancelled, selection: input.latest ? "latest" : "oldest" } })
    for (const { id } of ids) {
      const receipt: ReceiptViewV1 = { ...requiredReceipt(tx, id, input.actor.teammateId), state: "read", readAt: now, readBy: input.audit }
      let item = { message: messageView(tx, id), receipt }
      if (items.length > 0 && item.message.body.kind === "reference") break
      let candidate = result([...items, item])
      if (!fitsResult(candidate, request.incarnation, request.requestId)) {
        if (items.length > 0) break
        item = { message: messageView(tx, id, { reference: true }), receipt }
        candidate = result([item])
        fitResult(candidate, request.incarnation, request.requestId)
      }
      items = [...items, item]
    }
    const selected = result(items)
    fitResult(selected, request.incarnation, request.requestId)
    for (const item of items) tx.update(receipts).set({ state: "read", readAt: now,
      readBySession: input.audit?.session ?? null, readByWindow: input.audit?.window ?? null })
      .where(and(eq(receipts.messageId, item.message.messageId), eq(receipts.recipientId, input.actor.teammateId))).run()
    return selected
  }

  private ack(tx: BoardTransaction, request: AckRequest, now: string): Extract<RetainedResultV1, { op: "ack" }> {
    const { input } = request
    const message = tx.select({ expiresAt: messages.expiresAt }).from(messages).where(eq(messages.id, input.messageId)).get()
    if (message === undefined) fail(OperationCode.UnknownMessage)
    const before = requiredReceipt(tx, input.messageId, input.actor.teammateId)
    if (before.state === "cancelled" || before.state === "superseded") fail(OperationCode.ReceiptTerminal)
    if (before.state === "unread" && message.expiresAt !== null && message.expiresAt <= now) fail(OperationCode.MessageExpired)
    const receipt = acknowledge(before, now, input.note, input.audit)
    const result = { resultVersion: 1, op: "ack", kind: "snapshot", data: { receipt } } as const
    fitResult(result, request.incarnation, request.requestId)
    if (before.state !== "acked") saveAck(tx, receipt)
    return result
  }

  private bulk(tx: BoardTransaction, request: BulkRequest, now: string): AckAllResult | CancelResult {
    const actor = identity(tx, request.input.actor)
    let upper: number
    let root = request.requestId
    let after: BulkCursorV1["after"] = request.op === "ack-all" ? 0 : { storeSeq: 0, position: 0 }
    const previousId = request.input.previousRequestId
    if (previousId === null) upper = sequence(tx.get<{ n: number }>(sql`select coalesce(max(store_seq),0) as n from messages`)?.n ?? 0)
    else {
      const previous = this.retained(tx, previousId, request.incarnation)
      if (previous === null || previous.request.op !== request.op || previous.result.op !== request.op) fail(OperationCode.InvalidContinuation)
      const comparable = (value: RequestV1): string => canonicalJson({ ...value, requestId: null, input: { ...value.input, previousRequestId: null } })
      if (comparable(previous.request) !== comparable(request) || previous.result.data.cursor === null) fail(OperationCode.InvalidContinuation)
      if (previous.nextRequestId !== null) fail(OperationCode.ContinuationConflict)
      upper = previous.result.data.cursor.upper
      after = previous.result.data.cursor.after
      root = previous.result.data.cursor.rootRequestId
    }
    if (request.op === "ack-all") {
      if (typeof after !== "number") fail(OperationCode.InvalidContinuation)
      // A reply-expected message the actor has not answered is skipped, never acked: ack is not an answer.
      const rows = tx.all<{ id: string; seq: number; owed: number }>(sql`select m.id,m.store_seq as seq, ${owesReply(actor.teammateId)} as owed
        from receipts r join messages m on m.id=r.message_id
        where r.recipient_id=${actor.teammateId} and m.store_seq<=${upper} and m.store_seq>${after} and ${ackable(now)}
        order by m.store_seq limit ${BULK_LIMIT + 1}`)
      const selected: ReceiptViewV1[] = []
      const skipped: string[] = []
      let cursor: BulkCursorV1<number> | null = null
      for (let i = 0; i < Math.min(rows.length, BULK_LIMIT); i++) {
        const row = rows[i]!
        const receipt = row.owed === 1 ? null : acknowledge(requiredReceipt(tx, row.id, actor.teammateId), now, request.input.note, request.input.audit)
        const next = i + 1 < rows.length ? { rootRequestId: root, upper, after: sequence(row.seq, 1, upper) } : null
        const candidate: AckAllResult = { resultVersion: 1, op: "ack-all", kind: "snapshot",
          data: { actor, receipts: receipt === null ? selected : [...selected, receipt], skipped: receipt === null ? [...skipped, row.id] : skipped, cursor: next } }
        if (!fitsResult(candidate, request.incarnation, request.requestId, true)) {
          if (selected.length + skipped.length === 0) fail(OperationCode.ResultTooLarge)
          break
        }
        if (receipt === null) skipped.push(row.id)
        else selected.push(receipt)
        cursor = next
      }
      const result: AckAllResult = { resultVersion: 1, op: "ack-all", kind: "snapshot", data: { actor, receipts: selected, skipped, cursor } }
      fitResult(result, request.incarnation, request.requestId, true)
      for (const receipt of selected) saveAck(tx, receipt)
      return result
    }
    if (typeof after === "number") fail(OperationCode.InvalidContinuation)
    const selection = request.input.selection
    if (selection.kind === "ids") for (const id of selection.messageIds) {
      const message = tx.select({ sender: messages.senderId }).from(messages).where(eq(messages.id, id)).get()
      if (message === undefined) fail(OperationCode.UnknownMessage)
      if (message.sender !== actor.teammateId) fail(OperationCode.NotSender)
    }
    const filter = selection.kind === "ids" ? sql`m.id in (${idList(selection.messageIds)})` : sql`m.replace_key=${selection.replaceKey}`
    const rows = tx.all<{ id: string; seq: number; position: number; recipient: string }>(sql`
      select m.id,m.store_seq as seq,a.position,a.teammate_id as recipient from messages m join message_recipients a on a.message_id=m.id
      where m.sender_id=${actor.teammateId} and ${filter} and m.store_seq<=${upper}
      and (m.store_seq>${after.storeSeq} or (m.store_seq=${after.storeSeq} and a.position>${after.position}))
      order by m.store_seq,a.position limit ${BULK_LIMIT + 1}`)
    const selected: CancelResult["data"]["items"] = []
    let cursor: BulkCursorV1<{ storeSeq: number; position: number }> | null = null
    for (let i = 0; i < Math.min(rows.length, BULK_LIMIT); i++) {
      const row = rows[i]!
      const before = receiptView(tx, row.id, row.recipient)
      const item: CancelResult["data"]["items"][number] = { messageId: row.id, recipientId: row.recipient,
        state: before === null ? "missing" : before.state === "unread" ? "cancelled" : before.state, changed: before?.state === "unread" }
      const next = i + 1 < rows.length ? { rootRequestId: root, upper, after: { storeSeq: sequence(row.seq, 1, upper), position: sequence(row.position) } } : null
      const candidate: CancelResult = { resultVersion: 1, op: "cancel", kind: "snapshot", data: { actor, items: [...selected, item], cursor: next } }
      if (!fitsResult(candidate, request.incarnation, request.requestId, true)) {
        if (selected.length === 0) fail(OperationCode.ResultTooLarge)
        break
      }
      selected.push(item)
      cursor = next
    }
    const result: CancelResult = { resultVersion: 1, op: "cancel", kind: "snapshot", data: { actor, items: selected, cursor } }
    fitResult(result, request.incarnation, request.requestId, true)
    for (const item of selected) if (item.changed) tx.update(receipts).set({ state: "cancelled", cancelledAt: now,
      cancelledBySession: request.input.audit?.session ?? null, cancelledByWindow: request.input.audit?.window ?? null })
      .where(and(eq(receipts.messageId, item.messageId), eq(receipts.recipientId, item.recipientId))).run()
    return result
  }
}

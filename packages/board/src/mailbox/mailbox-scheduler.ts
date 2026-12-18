import { eq } from "drizzle-orm"
import { CHUNK_LIMIT, OperationCode, OperationError, RequestOp, canonicalJson } from "@ttt/core"
import type { BodyReferenceV1, DeliveryJob, DeliveryResult, ObservedResultV1, OperationReply, RegistrationV1, RequestV1, ResultLookup } from "@ttt/core"
import { digest, fail, messageId, operationResultBodies, operationResults, sequence, stamp, storeMeta, uuid } from "@ttt/engine"
import type { BoardDatabase, BoardTransaction } from "@ttt/engine"

import { IdentityRepository } from "../repositories/identity-repository.ts"
import { DeliveryRepository } from "../repositories/delivery-repository.ts"
import { QueryRepository } from "../repositories/query-repository.ts"
import { ViewBuilder } from "../repositories/view-builder.ts"
import type { WaitContext } from "../repositories/wait-repository.ts"
import { MailboxOperations } from "./mailbox-operations.ts"
import type { OperationCall, OperationOutcome, RetainedRecord } from "./mailbox-operations.ts"
import { RequestParser } from "./request-parser.ts"
import { ResultCodec } from "./result-codec.ts"

const parser = new RequestParser()
const codec = new ResultCodec()

/** Operations that hold live or idempotent state and never write an `operation_results` row. */
const NEVER_RETAINED: ReadonlySet<RequestV1["op"]> = new Set([
  RequestOp.WaitClaim,
  RequestOp.Register,
  RequestOp.Join,
  RequestOp.Leave,
  RequestOp.Rename,
  RequestOp.SessionCreate,
  RequestOp.SessionRename,
  RequestOp.Warnings,
  RequestOp.ThreadUpdate,
])

/**
 * The transaction owner for board requests: one writer transaction per request, store incarnation and config
 * revision checks, idempotent replay of retained results and their retention. Domain effects live in
 * `MailboxOperations`.
 */
export class MailboxScheduler {
  private readonly db: BoardDatabase
  private readonly configRevision: string
  private readonly operations = new MailboxOperations()

  constructor(db: BoardDatabase, options: { configRevision: string }) {
    this.db = db
    this.configRevision = digest(options.configRevision)
  }

  /** `context` is daemon-stamped connection/clock evidence; wait operations refuse without it. */
  execute(value: unknown, now: string = new Date().toISOString(), context: WaitContext | null = null): OperationReply {
    const { request, registration } = parser.claimedRequest(value)
    const time = stamp(now)
    return this.db.write<OperationReply>((tx) => {
      MailboxScheduler.requireIncarnation(tx, request.incarnation)
      const retains = !NEVER_RETAINED.has(request.op)
      if (retains) {
        const replay = this.replay(tx, request, registration, time)
        if (replay !== null) return { value: replay, changed: false }
      }
      if (request.configRevision !== this.configRevision) fail(OperationCode.ConfigMismatch)
      const call: OperationCall = {
        tx,
        now: time,
        context,
        registration,
        retained: (requestId) => this.retained(tx, requestId, request.incarnation),
      }
      const outcome = this.dispatch(call, request)
      if (outcome.stored === undefined) {
        const reply: OperationReply = {
          outcome: "committed",
          result: outcome.result,
          resultText: canonicalJson(outcome.result),
          nextRequestId: null,
          resolved: outcome.resolved,
        }
        return { value: reply, changed: outcome.changed }
      }
      const resultText = this.retain(tx, outcome.stored, outcome, time)
      outcome.after?.()
      const reply: OperationReply = { outcome: "committed", result: outcome.result, resultText, nextRequestId: null, resolved: outcome.resolved }
      return { value: reply, changed: true }
    })
  }

  lookup(requestId: string, incarnation: string): ResultLookup {
    uuid(requestId)
    uuid(incarnation)
    return this.db.read((tx) => {
      MailboxScheduler.requireIncarnation(tx, incarnation)
      const saved = this.retained(tx, requestId, incarnation)
      if (saved === null) return null
      return { result: saved.result, resultText: saved.resultText, nextRequestId: saved.nextRequestId, resolved: IdentityRepository.refsOf(saved.request) }
    })
  }

  /** With a daemon context, `now` is its wall sample: expiry and live-wait cover share one clock reading. */
  query(value: unknown, now: string = new Date().toISOString(), context: WaitContext | null = null): ObservedResultV1 {
    const query = QueryRepository.parse(value)
    const time = stamp(context === null ? now : new Date(context.clock.wallMs).toISOString())
    return this.db.read((tx) => {
      MailboxScheduler.requireIncarnation(tx, query.incarnation)
      return new QueryRepository(tx).snapshot(query, time, context)
    })
  }

  bodyChunk(reference: BodyReferenceV1, offset: number, maxBytes: number = CHUNK_LIMIT): Uint8Array {
    messageId(reference.messageId)
    sequence(reference.bytes)
    digest(reference.sha256)
    return this.db.read((tx) => new ViewBuilder(tx).bodySlice(reference, offset, maxBytes))
  }

  /** Daemon-scheduler work on the writer: claim, finish or reset active-delivery attempts. */
  delivery(job: DeliveryJob, context: WaitContext): DeliveryResult {
    return this.db.write((tx) => {
      const { result, changed } = new DeliveryRepository(tx).delivery(job, context)
      return { value: result, changed }
    })
  }

  /** Scheduler-owned settlement, separate from observation/consumption and bounded to 100 receipts. */
  settleExpired(now: string = new Date().toISOString()): number {
    const time = stamp(now)
    return this.db.write((tx) => {
      const settled = new DeliveryRepository(tx).settleExpired(time)
      return { value: settled, changed: settled > 0 }
    })
  }

  private static requireIncarnation(tx: BoardTransaction, incarnation: string): void {
    const stored = tx.select({ incarnation: storeMeta.incarnation }).from(storeMeta).where(eq(storeMeta.id, 1)).get()
    if (stored?.incarnation !== incarnation) fail(OperationCode.IncarnationMismatch)
  }

  private dispatch(call: OperationCall, request: RequestV1): OperationOutcome {
    switch (request.op) {
      case RequestOp.Send: return this.operations.send(call, request)
      case RequestOp.Reply: return this.operations.reply(call, request)
      case RequestOp.Broadcast: return this.operations.broadcast(call, request)
      case RequestOp.Read: return this.operations.read(call, request)
      case RequestOp.Ack: return this.operations.ack(call, request)
      case RequestOp.AckAll: return this.operations.ackAll(call, request)
      case RequestOp.Cancel: return this.operations.cancel(call, request)
      case RequestOp.Wait: return this.operations.wait(call, request)
      case RequestOp.WaitClaim: return this.operations.waitClaim(call, request)
      case RequestOp.WaitFinish: return this.operations.waitFinish(call, request)
      case RequestOp.Register: return this.operations.register(call, request)
      case RequestOp.Join: return this.operations.join(call, request)
      case RequestOp.Leave: return this.operations.leave(call, request)
      case RequestOp.Rename: return this.operations.rename(call, request)
      case RequestOp.SessionCreate: return this.operations.sessionCreate(call, request)
      case RequestOp.SessionRename: return this.operations.sessionRename(call, request)
      case RequestOp.Warnings: return this.operations.warnings(call, request)
      case RequestOp.ThreadUpdate: return this.operations.threadUpdate(call, request)
    }
  }

  /** A retained result for this request key, re-resolving a registration claim without creating identities. */
  private replay(tx: BoardTransaction, request: RequestV1, registration: RegistrationV1 | null, now: string): OperationReply | null {
    const saved = this.retained(tx, request.requestId, request.incarnation)
    if (saved === null) return null
    let resolved = null
    let comparable = request
    if (registration !== null) {
      const applied = new IdentityRepository(tx).applyRegistration(request, registration, now, false)
      if (applied === null) fail(OperationCode.StaleBinding)
      resolved = applied.resolved
      comparable = applied.request
    }
    if (canonicalJson(saved.request) !== canonicalJson(comparable)) fail(OperationCode.RequestKeyConflict)
    return { outcome: "replay", result: saved.result, resultText: saved.resultText, nextRequestId: saved.nextRequestId, resolved }
  }

  /** Records the result and pins its bodies. Decodes our own output first: no invalid result may become a replay obligation. */
  private retain(tx: BoardTransaction, request: RequestV1, outcome: OperationOutcome, now: string): string {
    const bulk = parser.isBulk(request)
    codec.requireFit(outcome.result, request.incarnation, request.requestId, bulk)
    codec.decodeResult(outcome.result, request, now)
    const resultText = canonicalJson(outcome.result)
    tx.insert(operationResults).values({
      requestId: request.requestId,
      incarnation: request.incarnation,
      op: request.op,
      actorId: request.input.actor.teammateId,
      inputVersion: 1,
      resultVersion: 1,
      request: canonicalJson(request),
      result: resultText,
      committedAt: now,
      previousRequestId: bulk ? request.input.previousRequestId : null,
    }).run()
    const views = new ViewBuilder(tx)
    for (const [position, reference] of codec.bodyReferences(outcome.result).entries()) {
      views.verifyBody(reference)
      tx.insert(operationResultBodies).values({ requestId: request.requestId, position, messageId: reference.messageId }).run()
    }
    return resultText
  }

  private retained(tx: BoardTransaction, id: string, incarnation: string): RetainedRecord | null {
    const row = tx.select().from(operationResults).where(eq(operationResults.requestId, id)).get()
    if (row === undefined) return null
    try {
      const request = parser.request(row.request)
      const bulk = parser.isBulk(request)
      const rowMatches = row.incarnation === incarnation
        && request.incarnation === incarnation
        && request.requestId === id
        && row.op === request.op
        && row.actorId === request.input.actor.teammateId
        && row.inputVersion === 1
        && row.resultVersion === 1
        && canonicalJson(request) === row.request
        && row.previousRequestId === (bulk ? request.input.previousRequestId : null)
      if (!rowMatches) fail(OperationCode.IncompatibleResult)
      const result = codec.decodeResult(row.result, request, stamp(row.committedAt))
      if (canonicalJson(result) !== row.result) fail(OperationCode.IncompatibleResult)
      const references = codec.bodyReferences(result)
      const pins = tx.select().from(operationResultBodies).where(eq(operationResultBodies.requestId, id)).orderBy(operationResultBodies.position).all()
      const pinsMatch = references.length === pins.length
        && pins.every((pin, index) => pin.position === index && pin.messageId === references[index]?.messageId)
      if (!pinsMatch) fail(OperationCode.IncompatibleResult, "body pins mismatch")
      const views = new ViewBuilder(tx)
      for (const reference of references) views.verifyBody(reference)
      codec.requireFit(result, incarnation, id, bulk)
      const next = tx.select({ id: operationResults.requestId }).from(operationResults).where(eq(operationResults.previousRequestId, id)).get()
      return { request, result, resultText: row.result, nextRequestId: next?.id ?? null, resolved: IdentityRepository.refsOf(request) }
    } catch(error) {
      if (error instanceof OperationError && error.code === OperationCode.IncompatibleResult) throw error
      throw new OperationError(OperationCode.IncompatibleResult, "invalid retained operation", { cause: error })
    }
  }
}

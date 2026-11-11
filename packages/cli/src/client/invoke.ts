import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { OperationCode, canonicalJson, parseClaimedRequest, parseRequest } from "@ttt/board"
import type { RequestV1, WaitDeadlineV1, WaitViewV1 } from "@ttt/board"
import { CliError } from "../cli-error.ts"
import { TransportCode, WATCH_LIMIT_MS } from "../protocol.ts"
import { DaemonConnection } from "./connection.ts"
import type { ApiCall, ApiOutcome } from "./connection.ts"
import type { RecoveryOutput } from "./output.ts"
import { recordRef } from "./recovery.ts"
import type { RecordRef, RecoveryStore, SavedRequest } from "./recovery.ts"

type Bulk = Extract<RequestV1, { op: "ack-all" | "cancel" }>
type Options = { store: RecoveryStore; connection: DaemonConnection; output: RecoveryOutput }

/** Publish new intent before dispatch. Ordinary commands adopt this operation at their cutover. */
export async function executeDurably(options: Options & { request: unknown }): Promise<void> {
  const saved = await options.store.publish(options.request)
  await retrySaved({ ...options, saved })
}

/**
 * Retry the exact saved operation. A bulk chain is reconciled from its earliest local ancestor; committed
 * successors without a local envelope are followed by result-only lookup. Envelopes are removed only after
 * the whole chain's output succeeded: children first, root last. Only envelopes reconciled here are removed.
 * Only one full envelope is held at a time; delivered ones are kept as compact `RecordRef`s.
 */
export async function retrySaved(options: Options & { saved: SavedRequest }): Promise<void> {
  const { store } = options
  let current: SavedRequest | null = await earliest(store, options.saved)
  const rootId = current.request.requestId
  // Exactly the local envelopes whose committed results were delivered, in chain order. Only these are removed.
  const resolved: RecordRef[] = []
  const seen = new Set<string>()
  let observed: { request: RequestV1; result: ApiOutcome & { kind: "result" } } | null = null
  for (;;) {
    let request: RequestV1
    let result: ApiOutcome & { kind: "result" }
    const key = current?.request.requestId ?? observed?.request.requestId
    if (key !== undefined) {
      if (seen.has(key)) throw new CliError(`bulk chain revisits ${key}; local records retained`, 2)
      seen.add(key)
    }
    if (current !== null) {
      request = await execute(options, current)
      result = await deliver(options, request, await call(options, current, request))
      resolved.push(recordRef(current))
    } else if (observed !== null) {
      ({ request, result } = observed)
    } else break
    if (request.op !== "ack-all" && request.op !== "cancel") break
    if ((result.result as { data: { cursor: unknown } }).data.cursor === null) break
    current = null
    observed = null
    if (result.nextRequestId !== null) {
      const next = await store.select(result.nextRequestId, request.incarnation)
      if (next !== null) { current = successor(next, request); continue }
      // Committed successor without a local envelope: show its retained result; never execute it again.
      const looked = await options.connection.call({ type: "lookup", incarnation: request.incarnation, requestId: result.nextRequestId, request: null },
        (messageId, bytes) => options.output.body(messageId, bytes))
      const child: RequestV1 = parseRequest(canonicalJson({ ...request, requestId: result.nextRequestId,
        input: { ...request.input, previousRequestId: request.requestId } }))
      observed = { request: child, result: await deliver(options, child, looked) }
      continue
    }
    const candidates = await children(store, request)
    if (candidates.length > 1) throw new CliError(`multiple pending successors of ${request.requestId}; select an exact request`, 2)
    current = candidates[0] ?? await store.publish({ ...request, requestId: randomUUID(), input: { ...request.input, previousRequestId: request.requestId } })
  }
  await cleanup(store, rootId, resolved)
}

async function execute({ store }: Options, saved: SavedRequest): Promise<RequestV1> {
  await store.confirm(saved)
  // Decode held canonical bytes again: callers cannot mutate the request object to change a retry.
  return parseClaimedRequest(saved.text).request
}

async function call({ connection, output }: Options, saved: SavedRequest, request: RequestV1): Promise<ApiOutcome> {
  const claimed = saved.registration === null ? request : { ...request, registration: saved.registration }
  try {
    return await connection.call({ type: "execute", request: claimed }, (messageId, bytes) => output.body(messageId, bytes))
  } catch(error) {
    throw new CliError(`request ${request.requestId} in ${request.incarnation}: outcome/output unresolved; recovery record ${saved.request.requestId} retained (${error instanceof Error ? error.message : String(error)})`, 3)
  }
}

/** Write one outcome. Only a delivered result continues; every failure keeps all local envelopes. */
async function deliver({ output }: Options, request: RequestV1, outcome: ApiOutcome): Promise<ApiOutcome & { kind: "result" }> {
  try { await output.write(`${JSON.stringify({ v: 1, ...outcome })}\n`) } catch(error) {
    const what = outcome.kind === "result" ? `${outcome.outcome} result` : outcome.kind === "error" ? `rejection ${outcome.code}` : "missing-result observation"
    throw new CliError(`request ${request.requestId}: ${what} not delivered; recovery record retained (${String(error)})`, 3)
  }
  if (outcome.kind !== "result") throw new CliError(`request ${request.requestId}: ${outcome.kind === "error" ? outcome.code : "no retained result"}; recovery record retained`, 1)
  return outcome
}

/** Walk back through local predecessors so a chain always resolves in order. Self-links and cycles refuse. */
async function earliest(store: RecoveryStore, saved: SavedRequest): Promise<SavedRequest> {
  let current = saved
  const seen = new Set<string>()
  for (;;) {
    const request = current.request
    if (seen.has(request.requestId)) throw new CliError(`local bulk records form a cycle at ${request.requestId}; nothing was sent`, 2)
    seen.add(request.requestId)
    if ((request.op !== "ack-all" && request.op !== "cancel") || request.input.previousRequestId === null) return current
    if (request.input.previousRequestId === request.requestId) throw new CliError(`local record ${request.requestId} names itself as its predecessor; nothing was sent`, 2)
    const parent = await store.select(request.input.previousRequestId, request.incarnation)
    if (parent === null) return current
    successor(current, parent.request)
    current = parent
  }
}

/** A local successor must name this parent and repeat its semantic input exactly. */
function successor(child: SavedRequest, parent: RequestV1): SavedRequest {
  const request = child.request
  if ((parent.op !== "ack-all" && parent.op !== "cancel") || (request.op !== "ack-all" && request.op !== "cancel")
    || request.input.previousRequestId !== parent.requestId
    || canonicalJson({ ...request, requestId: parent.requestId, input: { ...request.input, previousRequestId: parent.input.previousRequestId } }) !== canonicalJson(parent)) {
    throw new CliError(`local successor ${request.requestId} does not continue ${parent.requestId} with the same input`, 2)
  }
  return child
}

async function children(store: RecoveryStore, parent: Bulk): Promise<SavedRequest[]> {
  const found: SavedRequest[] = []
  let after: string | undefined
  do {
    const page = await store.list(after === undefined ? {} : { after })
    for (const item of page.items) {
      if (item.condition !== "pending" || item.incarnation !== parent.incarnation || item.op !== parent.op || item.requestId === null) continue
      const saved = await store.load(item.requestId, item.incarnation)
      const request = saved.request
      if ((request.op !== "ack-all" && request.op !== "cancel") || request.input.previousRequestId !== parent.requestId) continue
      found.push(successor(saved, parent))
      if (found.length > 1) return found
    }
    after = page.next ?? undefined
  } while (after !== undefined)
  return found
}

/**
 * Remove only envelopes whose committed results this invocation delivered: descendants first, root last.
 * Rival or unreconciled pending records are never touched. `remove` re-verifies each file's identity.
 */
async function cleanup(store: RecoveryStore, rootId: string, resolved: RecordRef[]): Promise<void> {
  try {
    for (const ref of resolved.toReversed()) await store.remove(ref)
  } catch(error) {
    // The failed step may be the unlink or only its directory flush, so do not claim whether the file remains.
    const incarnation = resolved[0]?.incarnation ?? ""
    throw new CliError(`operation committed; local recovery cleanup unresolved for request ${rootId} in incarnation ${incarnation}`
      + ` (inspect with: ttt recover show ${rootId} --incarnation ${incarnation}): ${String(error)}`, 3)
  }
}

type Opening = Extract<RequestV1, { op: "wait" | "send" | "reply" | "broadcast" }>
type Result = ApiOutcome & { kind: "result" }
export type WaitRead = { max: number; latest: boolean }
/** One allowance after the deadline for the daemon's terminal answer, then the outcome stays unresolved. */
const TERMINAL_ALLOWANCE_MS = 250
/** The connection was lost or timed out: every pending outcome is unknown, so reconcile by key after reconnect. */
class Lost extends Error {}

/** Publish the opening request (read-wait or send-with-wait), then run its continuation. */
export async function waitDurably(options: Options & { request: unknown; read: WaitRead }): Promise<void> {
  await continueWait({ ...options, saved: await options.store.publish(options.request) })
}

/**
 * Resume a wait under its original key and deadline. The opening replays its retained result, so neither the
 * send nor the deadline renews. Each linked read is published before dispatch; a committed nonempty read ends
 * the wait. Disconnect reconnects with backoff, never starts a daemon, and gives up unresolved after the deadline.
 * Records are removed only after terminal output: linked reads first, the opening last.
 */
export async function continueWait(options: Options & { saved: SavedRequest; read: WaitRead }): Promise<void> {
  const { store } = options
  const opening = await execute(options, options.saved)
  const wait = opening.op === "wait" || opening.op === "send" || opening.op === "reply" || opening.op === "broadcast" ? opening : null
  const waitId = wait === null ? undefined : wait.op === "wait" ? wait.input.waitId : wait.input.wait?.waitId
  if (wait === null || waitId === undefined) throw new CliError(`request ${opening.requestId} opens no wait`, 2)
  let connection = options.connection
  const api = async(apiCall: ApiCall): Promise<ApiOutcome> => {
    try { return await connection.call(apiCall, (messageId, bytes) => options.output.body(messageId, bytes)) } catch(error) { throw new Lost(String(error)) }
  }
  const step = (op: string, input: object): RequestV1 => parseRequest(canonicalJson({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(),
    incarnation: wait.incarnation, configRevision: wait.configRevision, caller: wait.caller, op, input: { actor: wait.input.actor, waitId, ...input } }))
  const resolved = [recordRef(options.saved)]
  const finish = async(outcome: ApiOutcome, request: RequestV1): Promise<void> => {
    await deliver(options, request, outcome)
    await cleanup(store, wait.requestId, resolved)
  }

  const open = await deliver(options, wait, await call(options, options.saved, wait))
  const deadline = (open.result as { data: { deadline?: WaitDeadlineV1 | null; wait?: { deadline: WaitDeadlineV1 } } }).data
  const until = deadline.deadline === null ? null : deadline.deadline ?? deadline.wait!.deadline
  if (until === null) { await cleanup(store, wait.requestId, resolved); return } // idle exit: no wait row

  /** One linked read. Empty: its record goes (it changed nothing). Nonempty: output, then the whole chain goes. */
  const read = async(child: SavedRequest): Promise<"empty" | "closed" | "done"> => {
    const request = await execute(options, child)
    const outcome = await api({ type: "execute", request })
    if (outcome.kind === "error" && outcome.code === OperationCode.WaitClosed) { await store.remove(recordRef(child)); return "closed" }
    const result = await deliver(options, request, outcome)
    if ((result.result as { data: { empty: boolean } }).data.empty) { await store.remove(recordRef(child)); return "empty" }
    resolved.push(recordRef(child))
    await cleanup(store, wait.requestId, resolved)
    return "done"
  }
  const terminal = async(view: WaitViewV1, request: RequestV1, outcome: Result): Promise<void> => {
    // A terminal wait admits no further read, so a linked child with a retained result is settled; a missing one stays.
    for (const child of await linked(store, wait, waitId)) {
      const settled = await api({ type: "lookup", incarnation: wait.incarnation, requestId: child.request.requestId, request: null })
      if (settled.kind === "result") resolved.push(recordRef(child))
    }
    if (view.state !== "arrived" || view.arrivalRequestId === null) { await finish(outcome, request); return }
    // The arrival read committed but its local record is gone: show its retained result, never read again.
    await finish(await api({ type: "lookup", incarnation: wait.incarnation, requestId: view.arrivalRequestId, request: null }), request)
  }

  let backoff = 100
  for (;;) {
    try {
      const claimed = step("wait-claim", {})
      const claim = await api({ type: "execute", request: claimed })
      if (claim.kind === "error" && claim.code === OperationCode.ClaimConflict) throw new CliError(`wait ${waitId} is already active on another connection; records retained`, 1)
      const view = (await deliver(options, claimed, claim)).result as { data: WaitViewV1 }
      if (view.data.state !== "active") { await terminal(view.data, claimed, claim as Result); return }
      backoff = 100
      for (const child of await linked(store, wait, waitId)) if (await read(child) === "done") return
      // ponytail: the client schedules by wall time only; the daemon's boot-time clock decides expiry.
      for (let left = until.wallMs - Date.now(); left > 0; left = until.wallMs - Date.now()) {
        // Register before the scan, so a commit after it always wakes this wait.
        const woken = api({ type: "watch", timeoutMs: Math.min(left, WATCH_LIMIT_MS) })
        woken.catch(() => undefined)
        const state = await read(await store.publish(step("read", { max: options.read.max, latest: options.read.latest, only: null, audit: wait.op === "wait" ? null : wait.input.audit })))
        if (state === "done") return
        if (state === "closed") break
        const wake = await woken
        if (wake.kind === "error") {
          if (wake.code === TransportCode.Draining || wake.code === OperationCode.Busy) throw new Lost(wake.code)
          throw new CliError(`wait ${waitId}: watch refused (${wake.code}); records retained`, 4)
        }
      }
      for (let attempt = 0; ; attempt++) {
        const request = step("wait-finish", { outcome: "timed-out" })
        const outcome = await api({ type: "execute", request })
        if (outcome.kind === "error" && outcome.code === OperationCode.WaitActive && attempt === 0) { await sleep(TERMINAL_ALLOWANCE_MS); continue }
        const done = await deliver(options, request, outcome)
        await terminal((done.result as { data: WaitViewV1 }).data, request, done)
        return
      }
    } catch(error) {
      if (!(error instanceof Lost)) throw error
      connection.close()
      if (Date.now() > until.wallMs + TERMINAL_ALLOWANCE_MS) throw new CliError(`wait ${waitId}: outcome unresolved at its deadline; recovery record ${wait.requestId} retained (${error.message})`, 3)
      await sleep(backoff)
      backoff = Math.min(backoff * 2, 2000)
      try { connection = await DaemonConnection.open(store.home) } catch { /* retried until the deadline */ }
    }
  }
}

/** Saved linked reads of one wait, in this incarnation. */
async function linked(store: RecoveryStore, wait: Opening, waitId: string): Promise<SavedRequest[]> {
  const found: SavedRequest[] = []
  let after: string | undefined
  do {
    const page = await store.list(after === undefined ? {} : { after })
    for (const item of page.items) {
      if (item.condition !== "pending" || item.incarnation !== wait.incarnation || item.op !== "read" || item.requestId === null) continue
      const saved = await store.load(item.requestId, item.incarnation)
      if (saved.request.op === "read" && saved.request.input.waitId === waitId) found.push(saved)
    }
    after = page.next ?? undefined
  } while (after !== undefined)
  return found
}

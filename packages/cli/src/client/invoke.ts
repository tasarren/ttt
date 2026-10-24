import { randomUUID } from "node:crypto"
import { canonicalJson, parseRequest } from "@ttt/board"
import type { RequestV1 } from "@ttt/board"
import { CliError } from "../cli-error.ts"
import type { ApiOutcome, DaemonConnection } from "./connection.ts"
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
  return parseRequest(saved.text)
}

async function call({ connection, output }: Options, saved: SavedRequest, request: RequestV1): Promise<ApiOutcome> {
  try {
    return await connection.call({ type: "execute", request }, (messageId, bytes) => output.body(messageId, bytes))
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

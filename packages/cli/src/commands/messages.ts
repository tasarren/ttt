import { setTimeout as sleep } from "node:timers/promises"

import type {
  ActorRef, AuditV1, MessageViewV1, ReceiptViewV1, RegistrationV1, RequestV1, WaitDeadlineV1, WaitPolicyV1,
} from "@ttt/core"
import { CliError } from "@ttt/core"

import type { CliContext } from "../cli-context.ts"
import { actorOf, adoptClaims, boundTeammate, directory, openApi, placeholder } from "../cli-context.ts"
import { labelOf, shown } from "../message-formatter.ts"
import type { ShownMessage } from "../message-formatter.ts"
import { execute, registrationOf, requestOf } from "../request-builder.ts"
import type { Executed } from "../request-builder.ts"

export { labelOf, shown }
export type { ShownMessage }

export function auditOf(ctx: CliContext): AuditV1 {
  // The audit `window` field carries the acting teammate's name, which `status` shows as `by NAME`.
  return ctx.claim === null ? null : { session: ctx.session, window: ctx.senderName }
}

/**
 * Registers an unbound caller for commands that only observe (`whoami`, `inbox`) through the
 * `register` operation, which binds the seat and writes no message, cancel or receipt row.
 */
export async function ensureRegistered(ctx: CliContext): Promise<void> {
  if (ctx.claim === null) return
  const teammate = boundTeammate(ctx.claim, await directory(ctx))
  if (teammate !== undefined) {
    ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
    ctx.senderName = teammate.name
    return
  }
  const { complete } = await dispatch(ctx, "register", { actor: placeholder() }, registrationOf(ctx))
  await complete()
}

/** Request actor: a joined chat is already resolved; a verified claim uses random placeholders its claim replaces. */
export function actorInput(ctx: CliContext): ActorRef {
  return ctx.actor ?? placeholder()
}

export async function dispatch(ctx: CliContext, op: RequestV1["op"], input: unknown, registration?: RegistrationV1): Promise<Executed & { request: RequestV1 }> {
  const api = await openApi(ctx)
  const request = requestOf(api, op, input)
  const result = await execute(ctx, request, registration)
  if (registration !== undefined) await adoptClaims(ctx)
  return { ...result, request }
}

export interface WaitOpening {
  deadline: WaitDeadlineV1 | null
  idle: boolean
  complete: () => Promise<void>
}

/** Open a read wait (or claim the wait a send opened) and return its frozen deadline. */
export async function openWait(ctx: CliContext, waitId: string, options: {
  timeoutSeconds: number | null
  policy: WaitPolicyV1
  registration?: RegistrationV1
}): Promise<WaitOpening> {
  const actor = actorInput(ctx)
  const executed = await dispatch(ctx, "wait", { actor, waitId, timeoutSeconds: options.timeoutSeconds, policy: options.policy }, options.registration)
  const data = (executed.outcome.result as { data: { outcome: "waiting" | "idle-exit"; deadline: WaitDeadlineV1 | null } }).data
  return { deadline: data.deadline, idle: data.outcome === "idle-exit", complete: executed.complete }
}

/** Claim the wait on this connection. A wait that already closed is a normal terminal outcome. */
async function claimWait(ctx: CliContext, waitId: string): Promise<boolean> {
  try {
    const executed = await dispatch(ctx, "wait-claim", { actor: await concreteActor(ctx), waitId })
    const state = (executed.outcome.result as { data: { state: string } }).data.state
    await executed.complete()
    if (state !== "active" && state !== "arrived") throw new CliError(`wait ${waitId} is ${state}`, 1)
    return true
  } catch(error) {
    if (error instanceof CliError && error.message === "WAIT_CLOSED") return false
    throw error
  }
}

async function finishWait(ctx: CliContext, waitId: string): Promise<void> {
  const executed = await dispatch(ctx, "wait-finish", { actor: await concreteActor(ctx), waitId, outcome: "timed-out" })
  await executed.complete()
}

async function concreteActor(ctx: CliContext): Promise<ActorRef> {
  if (ctx.actor !== null) return ctx.actor
  return actorOf(ctx)
}

/** Claims the wait and returns what arrived; null when another claimant holds it or the deadline passes (then finished). */
export async function awaitMail(ctx: CliContext, waitId: string, deadline: WaitDeadlineV1, max: number): Promise<ShownMessage[] | null> {
  if (!await claimWait(ctx, waitId)) return null
  const messages = await waitForArrival(ctx, waitId, deadline, max, auditOf(ctx))
  if (messages === null) await finishWait(ctx, waitId).catch(() => undefined)
  return messages
}

async function waitForArrival(ctx: CliContext, waitId: string, deadline: WaitDeadlineV1, max: number, audit: AuditV1): Promise<ShownMessage[] | null> {
  for (;;) {
    let executed: Executed
    try {
      executed = await dispatch(ctx, "read", { actor: await concreteActor(ctx), max, latest: false, only: null, audit, waitId })
    } catch(error) {
      if (error instanceof CliError && error.message === "WAIT_CLOSED") return null
      throw error
    }
    const data = (executed.outcome.result as { data: { items: { message: MessageViewV1; receipt: ReceiptViewV1 }[]; empty: boolean } }).data
    await executed.complete()
    if (!data.empty) return data.items.map((item) => shown(item.message, executed.bodies, ctx.session))
    const left = deadline.wallMs - Date.now()
    if (left <= 0) return null
    await sleep(Math.min(left, 250))
  }
}

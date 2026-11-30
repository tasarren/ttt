import { setTimeout as sleep } from "node:timers/promises"

import type {
  ActorRef, AuditV1, MessageHeaderV1, MessageViewV1, ReceiptViewV1, RegistrationV1, RequestV1, WaitDeadlineV1, WaitPolicyV1,
} from "@ttt/board"

import { CliError } from "../cli-error.ts"
import type { Context, Executed } from "../context.ts"
import { actorOf, adoptClaims, boundTeammate, directory, execute, openApi, placeholder, registrationOf, requestOf } from "../context.ts"

/** A message as the renderers show it: teammates labelled for the caller and the body text resolved. */
export type ShownMessage = Omit<MessageViewV1, "sender" | "recipients" | "body"> & { from: string; recipients: string[]; body: string }

/** A teammate as the caller names it: NAME in the caller's session, SESSION:NAME from another one. */
export function labelOf(view: { session: string; teammate: string }, session: string): string {
  return view.session.toLowerCase() === session.toLowerCase() ? view.teammate : `${view.session}:${view.teammate}`
}

/** Labels a view for `session`; the body is inline text, the streamed bytes for its reference, or the header preview. */
export function shown(view: MessageViewV1 | MessageHeaderV1, bodies: Map<string, string>, session: string): ShownMessage {
  const { sender, recipients, ...rest } = view
  const body = !("body" in view) ? view.preview : view.body.kind === "inline" ? view.body.text : bodies.get(view.messageId) ?? ""
  return { ...rest, from: labelOf(sender, session), recipients: recipients.map((recipient) => labelOf(recipient, session)), body }
}

export function auditOf(ctx: Context): AuditV1 {
  // The audit `window` field carries the acting teammate's name, which `status` shows as `by NAME`.
  return ctx.senderPane === "" ? null : { session: ctx.session, window: ctx.senderName }
}

/**
 * Registers an unbound tmux caller for commands that only observe (`whoami`, `inbox`) through the
 * `register` operation, which binds the pane and writes no message, cancel or receipt row.
 * A pane with an active binding stays query-only.
 */
export async function ensureRegistered(ctx: Context): Promise<void> {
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

/** Request actor: a joined chat is already resolved; a verified pane uses random placeholders its claim replaces. */
export function actorInput(ctx: Context): ActorRef {
  return ctx.actor ?? placeholder()
}

export async function dispatch(ctx: Context, op: RequestV1["op"], input: unknown, registration?: RegistrationV1): Promise<Executed & { request: RequestV1 }> {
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
export async function openWait(ctx: Context, waitId: string, options: {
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
async function claimWait(ctx: Context, waitId: string): Promise<boolean> {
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

async function finishWait(ctx: Context, waitId: string): Promise<void> {
  const executed = await dispatch(ctx, "wait-finish", { actor: await concreteActor(ctx), waitId, outcome: "timed-out" })
  await executed.complete()
}

async function concreteActor(ctx: Context): Promise<ActorRef> {
  if (ctx.actor !== null) return ctx.actor
  return actorOf(ctx)
}

/** Poll the linked read until mail arrives or the frozen deadline passes. */
/** Claims the wait and returns what arrived; null when another claimant holds it or the deadline passes (then finished). */
export async function awaitMail(ctx: Context, waitId: string, deadline: WaitDeadlineV1, max: number): Promise<ShownMessage[] | null> {
  if (!await claimWait(ctx, waitId)) return null
  const messages = await waitForArrival(ctx, waitId, deadline, max, auditOf(ctx))
  if (messages === null) await finishWait(ctx, waitId).catch(() => undefined)
  return messages
}

async function waitForArrival(ctx: Context, waitId: string, deadline: WaitDeadlineV1, max: number, audit: AuditV1): Promise<ShownMessage[] | null> {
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

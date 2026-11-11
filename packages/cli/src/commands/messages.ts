import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"

import { BOARD_VERSION, canonicalJson } from "@ttt/board"
import type {
  ActorRef, AuditV1, BoardMessage, MessageHeaderV1, MessageReceipt, MessageViewV1, ReceiptViewV1, RegistrationV1, RequestV1, WaitDeadlineV1, WaitPolicyV1,
} from "@ttt/board"

import { CliError } from "../cli-error.ts"
import type { Context, Executed } from "../context.ts"
import { actorOf, adoptClaims, directory, execute, openApi, placeholder, registrationOf, requestOf, resolveExplicit } from "../context.ts"

/** The body text of a view: inline text, or the streamed bytes the daemon sent for its reference. */
export function bodyOf(view: MessageViewV1 | MessageHeaderV1, bodies: Map<string, string>): string {
  if (!("body" in view)) return view.preview
  return view.body.kind === "inline" ? view.body.text : bodies.get(view.messageId) ?? ""
}

/** Adapter to the existing renderers; one behavior lives in the formatters, not here. */
export function toBoardMessage(view: MessageViewV1 | MessageHeaderV1, bodies: Map<string, string>): BoardMessage {
  return {
    boardVersion: BOARD_VERSION,
    messageId: view.messageId,
    threadId: view.threadId,
    kind: view.kind,
    timestamp: view.timestamp,
    from: view.sender.teammate,
    recipients: view.recipients.map((recipient) => recipient.teammate),
    ...(view.inReplyTo === null ? {} : { inReplyTo: view.inReplyTo }),
    replyExpected: view.replyExpected,
    priority: view.priority,
    ...(view.replaceKey === null ? {} : { replaceKey: view.replaceKey }),
    ...(view.subject === null ? {} : { subject: view.subject }),
    ...(view.expiresAt === null ? {} : { expiresAt: view.expiresAt }),
    body: bodyOf(view, bodies),
  }
}

export function toReceipt(view: ReceiptViewV1, recipient: string): MessageReceipt {
  return {
    receiptVersion: 1,
    messageId: view.messageId,
    recipient,
    enqueuedAt: view.enqueuedAt,
    state: view.state,
    ...(view.seq === null ? {} : { seq: view.seq }),
    ...(view.notifiedAt === null ? {} : { notifiedAt: view.notifiedAt }),
    ...(view.readAt === null ? {} : { readAt: view.readAt }),
    ...(view.ackedAt === null ? {} : { ackedAt: view.ackedAt }),
    ...(view.ackNote === null ? {} : { ackNote: view.ackNote }),
    ...(view.supersededAt === null ? {} : { supersededAt: view.supersededAt }),
    ...(view.supersededBy === null ? {} : { supersededBy: view.supersededBy }),
    ...(view.cancelledAt === null ? {} : { cancelledAt: view.cancelledAt }),
    ...(view.cancelledBy === null ? {} : { cancelledBy: view.cancelledBy }),
    ...(view.readBy === null ? {} : { readBy: view.readBy }),
    ...(view.ackedBy === null ? {} : { ackedBy: view.ackedBy }),
  }
}

export function auditOf(ctx: Context): AuditV1 {
  // The audit `window` field carries the acting teammate's name, which `status` shows as `by NAME`.
  return ctx.senderPane === "" ? null : { session: ctx.session, window: ctx.senderName }
}

/**
 * Registers an unbound tmux caller for commands that only observe (`whoami`, `inbox`): the claim
 * rides on a cancel of a fresh random replace key, which matches no message and changes no
 * receipt. A pane with an active binding stays query-only.
 * ponytail: each first registration retains one empty cancel result; replace this with a real
 * `register` operation in the next schema change.
 */
export async function ensureRegistered(ctx: Context): Promise<void> {
  if (ctx.claim === null) return
  const found = await directory(ctx)
  const wanted = canonicalJson({ version: 1, kind: "tmux", server: ctx.claim.evidence.server, session: ctx.claim.evidence.session, pane: ctx.claim.evidence.pane })
  const bound = found.bindings.find((binding) => binding.descriptor === wanted)
  const teammate = found.teammates.find((item) => item.id === bound?.teammateId)
  if (teammate !== undefined) {
    ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
    ctx.senderName = teammate.name
    return
  }
  const input = { actor: placeholder(), selection: { kind: "replace", replaceKey: `register-${randomUUID()}` }, audit: auditOf(ctx), previousRequestId: null }
  const { complete } = await dispatch(ctx, "cancel", input, registrationOf(ctx))
  await complete()
}

/** Request actor: a verified caller uses random placeholders its claim replaces; --as resolves now. */
export async function actorInput(ctx: Context): Promise<ActorRef> {
  if (ctx.claim === null) return resolveExplicit(ctx)
  return ctx.actor ?? placeholder()
}

export async function dispatch(ctx: Context, op: RequestV1["op"], input: unknown, registration?: RegistrationV1): Promise<Executed & { request: RequestV1 }> {
  const api = await openApi(ctx)
  const request = requestOf(ctx, api, op, input)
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
  const actor = await actorInput(ctx)
  const executed = await dispatch(ctx, "wait", { actor, waitId, timeoutSeconds: options.timeoutSeconds, policy: options.policy }, options.registration)
  const data = (executed.outcome.result as { data: { outcome: "waiting" | "idle-exit"; deadline: WaitDeadlineV1 | null } }).data
  return { deadline: data.deadline, idle: data.outcome === "idle-exit", complete: executed.complete }
}

/** Claim the wait on this connection. A wait that already closed is a normal terminal outcome. */
export async function claimWait(ctx: Context, waitId: string): Promise<boolean> {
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

export async function finishWait(ctx: Context, waitId: string): Promise<void> {
  const executed = await dispatch(ctx, "wait-finish", { actor: await concreteActor(ctx), waitId, outcome: "timed-out" })
  await executed.complete()
}

async function concreteActor(ctx: Context): Promise<ActorRef> {
  if (ctx.actor !== null) return ctx.actor
  return actorOf(ctx)
}

/** Poll the linked read until mail arrives or the frozen deadline passes. */
export async function waitForArrival(ctx: Context, waitId: string, deadline: WaitDeadlineV1, max: number, audit: AuditV1): Promise<BoardMessage[] | null> {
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
    if (!data.empty) return data.items.map((item) => toBoardMessage(item.message, executed.bodies))
    const left = deadline.wallMs - Date.now()
    if (left <= 0) return null
    await sleep(Math.min(left, 250))
  }
}

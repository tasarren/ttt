import { randomUUID } from "node:crypto"

import { MessagePriority, OWNER } from "@ttt/board"
import type { MessageViewV1, WaitDeadlineV1 } from "@ttt/board"

import { MESSAGE_OPTIONS, boundedInt, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../args.ts"
import type { Parsed } from "../args.ts"
import { usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { directory, registrationOf, resolveTargets } from "../context.ts"
import { formatBatch, queryInbox } from "./inbox.ts"
import { actorInput, auditOf, awaitMail, dispatch, shown } from "./messages.ts"
import { notifyOwner } from "./owner.ts"
import { isScratchName } from "./tmux/normalize-window.ts"

const SEND_OPTIONS = { ...MESSAGE_OPTIONS, all: { type: "boolean", default: false }, level: { type: "string" }, subject: { type: "string" } } as const

/**
 * `ttt send TARGET... | --all`: posts to the newest open unnamed thread whose participants are exactly you and the
 * targets, else opens one. Named threads come from `ttt thread new`.
 */
export const send: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, SEND_OPTIONS)
  const owner = positionals.some((name) => name.toLowerCase() === OWNER)
  if (owner && (positionals.length > 1 || values.all)) throw usageError("owner is a single target: send it alone")
  if (owner) { await notifyOwner(ctx, values, body); return }
  if (values.level !== undefined) throw usageError("--level is for ttt send owner only")
  if (values.subject !== undefined) throw usageError("--subject is for ttt send owner only; name a thread with: ttt thread new NAME --with A,B -- MESSAGE")
  let targets = positionals
  if (values.all) {
    if (positionals.length > 0) throw usageError("--all cannot be combined with target names")
    // The directory holds this session only (matched by key); self is the actor ID, else the name key.
    const self = (item: { id: string; key: string }): boolean => ctx.actor === null ? item.key === ctx.senderName.toLowerCase() : item.id === ctx.actor.teammateId
    // Only teammates with an active binding (tmux or chat); an offline name still takes mail when named.
    const found = await directory(ctx)
    const seated = new Set(found.bindings.map((binding) => binding.teammateId))
    const agents = found.teammates.filter((item) => seated.has(item.id) && !self(item)).map((item) => item.name).sort()
    const skipped = agents.filter(isScratchName)
    targets = agents.filter((agent) => !isScratchName(agent))
    if (skipped.length > 0) process.stderr.write(`ttt: skipping ${skipped.join(", ")}: scratch name\n`)
    if (targets.length === 0) throw usageError("send --all has no recipients")
  }
  if (targets.length === 0) throw usageError("usage: ttt send TARGET... [options] -- MESSAGE")
  await deliver(ctx, { targets, thread: "reuse" }, values, body)
}

/** Top-level `ttt reply` is retired: a reply names its message inside the thread. */
export const reply: Handler = async() => {
  throw usageError("ttt reply is retired; use: ttt thread THREAD.M reply [--all | --to A,B] -- MESSAGE")
}

/**
 * Where a message goes. `inReplyTo` (stored ID) makes a reply; else `thread` picks a thread (`reuse`, a stored
 * thread ID) and absent opens a new one, named `subject` when given.
 */
export interface Route {
  targets: string[]
  inReplyTo?: string
  audience?: "sender" | "thread" | "explicit"
  /** A reply that reopens a closed thread first (participants only). */
  reopen?: boolean
  /** `reuse` or a stored thread ID. */
  thread?: string
  subject?: string
}

/** Sends one message and prints `queued ID -> NAMES`; returns the committed message. */
export async function deliver(
  ctx: Context,
  route: Route,
  values: Parsed<typeof MESSAGE_OPTIONS>["values"],
  bodyWords: string[] | undefined,
  quiet = false,
): Promise<MessageViewV1> {
  const payload = await readMessagePayload(values, bodyWords)
  if (values.timeout !== undefined && !values.wait) throw usageError("--timeout needs --wait")
  if (values.wait && values["no-reply"]) throw usageError("--wait needs a reply; drop --no-reply")
  const waitSeconds = values.wait ? boundedInt(values.timeout, "--timeout", ctx.settings.wait.seconds, ctx.settings.wait.maxSeconds) : undefined
  const targets = await resolveTargets(ctx, route.targets)
  const waitId = waitSeconds === undefined ? undefined : randomUUID()
  const op = route.inReplyTo !== undefined ? "reply" : targets.refs.length > 1 ? "broadcast" : "send"
  const input = {
    actor: actorInput(ctx),
    targets: targets.refs,
    body: payload.body,
    priority: payload.priority,
    replyExpected: payload.replyExpected,
    replaceKey: null,
    ttlSeconds: payload.ttlMs === undefined ? null : payload.ttlMs / 1_000,
    audit: auditOf(ctx),
    ...(waitId === undefined || waitSeconds === undefined ? {} : { wait: { waitId, seconds: waitSeconds } }),
    ...(op === "reply"
      ? { inReplyTo: route.inReplyTo, audience: route.audience ?? "sender", ...(route.reopen === true ? { reopen: true } : {}) }
      : { subject: route.subject ?? null, ...(route.thread === undefined ? {} : { thread: route.thread }), ...(op === "broadcast" ? { audience: "explicit" as const } : {}) }),
  }
  const executed = await dispatch(ctx, op, input, registrationOf(ctx, targets))
  const { outcome, bodies } = executed
  const data = (outcome.result as { data: { message: MessageViewV1; wait?: { waitId: string; deadline: WaitDeadlineV1 } } }).data
  const message = shown(data.message, bodies, ctx.session)
  const listening = data.wait === undefined ? "" : " (delivered directly)"
  if (!quiet) process.stdout.write(`${payload.priority === MessagePriority.Urgent ? "sent URGENT" : "queued"} ${message.ref ?? message.messageId} -> ${message.recipients.join(", ")}${listening}\n`)
  if (data.wait !== undefined && waitSeconds !== undefined) await awaitReply(ctx, data.wait.waitId, data.wait.deadline, waitSeconds)
  await executed.complete()
  return data.message
}

async function awaitReply(ctx: Context, waitId: string, deadline: WaitDeadlineV1, seconds: number): Promise<void> {
  const messages = await awaitMail(ctx, waitId, deadline, ctx.settings.readMax)
  if (messages === null) {
    process.stdout.write(`ttt: no reply within ${seconds}s; ${await unreadCount(ctx)} unread.\n`)
    return
  }
  process.stdout.write(`${formatBatch(messages, messages.length, false)}\n`)
}

async function unreadCount(ctx: Context): Promise<number> {
  return (await queryInbox(ctx))?.eligibleUnread ?? 0
}

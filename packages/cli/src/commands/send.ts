import { randomUUID } from "node:crypto"

import { MessageKind, MessagePriority } from "@ttt/board"
import type { MessageViewV1, WaitDeadlineV1 } from "@ttt/board"

import { MESSAGE_OPTIONS, boundedInt, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../args.ts"
import type { Parsed } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { registrationOf, resolveTargets } from "../context.ts"
import { formatBatch, queryInbox, queryStatus, queryThread } from "./inbox.ts"
import { actorInput, auditOf, claimWait, dispatch, finishWait, toBoardMessage, waitForArrival } from "./messages.ts"
import { isScratchName } from "./tmux/normalize-window.ts"

export const send: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, MESSAGE_OPTIONS)
  const [target, ...extra] = positionals
  if (target === undefined || extra.length > 0) throw usageError("usage: ttt send TARGET [options] -- MESSAGE")
  await deliver(ctx, { targets: [target], kind: MessageKind.Message, op: "send" }, values, body)
}

const BROADCAST_OPTIONS = { ...MESSAGE_OPTIONS, all: { type: "boolean", default: false } } as const

export const broadcast: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, BROADCAST_OPTIONS)
  let targets = positionals
  if (values.all) {
    if (positionals.length > 0) throw usageError("--all cannot be combined with target names")
    const live = (await ctx.tmux.inventory.listAllPanes()).filter((pane) => pane.session === ctx.session)
    const agents = [...new Set(live.flatMap((pane) => (pane.agent === undefined || pane.agent === ctx.senderName ? [] : [pane.agent])))].sort()
    const skipped = agents.filter(isScratchName)
    targets = agents.filter((agent) => !isScratchName(agent))
    if (skipped.length > 0) process.stderr.write(`ttt: skipping ${skipped.join(", ")}: scratch name\n`)
  }
  if (targets.length === 0) throw usageError("broadcast has no recipients")
  await deliver(ctx, { targets, kind: MessageKind.Broadcast, op: "broadcast" }, values, body)
}

const REPLY_OPTIONS = { ...MESSAGE_OPTIONS, to: { type: "string", default: "sender" }, reopen: { type: "boolean", default: false } } as const
const AUDIENCES = ["sender", "receiver", "both", "thread"]

export const reply: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, REPLY_OPTIONS)
  const [originalId, ...extra] = positionals
  if (originalId === undefined || extra.length > 0) throw usageError("usage: ttt reply MESSAGE_ID [options] -- MESSAGE")
  if (!AUDIENCES.includes(values.to)) throw usageError("--to must be sender, receiver, both, or thread")
  if (values.subject !== undefined) throw usageError("--subject is set on the thread root only")
  const audience = await replyAudience(ctx, originalId, values.to)
  if (audience.size === 0) throw new CliError(`message ${originalId} has no reply audience other than yourself`)
  await deliver(ctx, { targets: [...audience], kind: MessageKind.Reply, op: "reply", inReplyTo: originalId }, values, body)
}

async function replyAudience(ctx: Context, messageId: string, to: string): Promise<Set<string>> {
  const status = await queryStatus(ctx, messageId)
  const audience = new Set<string>()
  const add = (view: { session: string; teammate: string }): void => {
    const qualified = view.session.toLowerCase() === ctx.session.toLowerCase() ? view.teammate : `${view.session}:${view.teammate}`
    if (qualified.toLowerCase() !== ctx.senderName.toLowerCase()) audience.add(qualified)
  }
  if (to === "thread") {
    const thread = await queryThread(ctx, messageId)
    for (const item of thread.messages) {
      add(item.sender)
      for (const recipient of item.recipients) add(recipient)
    }
    return audience
  }
  if (to !== "receiver") add(status.message.sender)
  if (to !== "sender") for (const recipient of status.message.recipients) add(recipient)
  return audience
}

interface Route {
  targets: string[]
  kind: MessageKind
  op: "send" | "broadcast" | "reply"
  inReplyTo?: string
}

async function deliver(
  ctx: Context,
  route: Route,
  values: Parsed<typeof MESSAGE_OPTIONS>["values"] & { to?: string; reopen?: boolean },
  bodyWords: string[] | undefined,
): Promise<void> {
  const payload = await readMessagePayload(values, bodyWords)
  if (values.timeout !== undefined && !values.wait) throw usageError("--timeout needs --wait")
  if (values.wait && values["no-reply"]) throw usageError("--wait needs a reply; drop --no-reply")
  const waitSeconds = values.wait ? boundedInt(values.timeout, "--timeout", ctx.settings.wait.seconds, ctx.settings.wait.maxSeconds) : undefined
  const targets = await resolveTargets(ctx, route.targets)
  const waitId = waitSeconds === undefined ? undefined : randomUUID()
  const subject = payload.subject ?? null
  const input = {
    actor: await actorInput(ctx),
    targets: targets.refs,
    body: payload.body,
    priority: payload.priority,
    replyExpected: payload.replyExpected,
    replaceKey: payload.replaceKey ?? null,
    ttlSeconds: payload.ttlMs === undefined ? null : payload.ttlMs / 1_000,
    audit: auditOf(ctx),
    ...(waitId === undefined || waitSeconds === undefined ? {} : { wait: { waitId, seconds: waitSeconds } }),
    ...(route.op === "reply"
      ? { inReplyTo: route.inReplyTo, audience: (values.to ?? "sender") as "sender" | "receiver" | "both" | "thread", reopen: values.reopen }
      : route.op === "broadcast" ? { subject, audience: "explicit" as const } : { subject }),
  }
  const registration = registrationOf(ctx, targets)
  const executed = await dispatch(ctx, route.op, input, registration)
  const { outcome, bodies } = executed
  const data = (outcome.result as { data: { message: MessageViewV1; wait?: { waitId: string; deadline: WaitDeadlineV1 } } }).data
  const message = toBoardMessage(data.message, bodies)
  const to = message.recipients.join(", ")
  const thread = route.kind === MessageKind.Reply ? ` (thread ${message.threadId})` : ""
  const listening = data.wait === undefined ? "" : " (delivered directly)"
  if (payload.priority === MessagePriority.Urgent) process.stdout.write(`sent URGENT ${message.messageId} -> ${to}${thread}${listening}\n`)
  else process.stdout.write(`queued ${message.messageId} -> ${to}${thread}${listening}\n`)
  if (data.wait !== undefined && waitSeconds !== undefined) {
    await awaitReply(ctx, data.wait.waitId, data.wait.deadline, waitSeconds)
    await executed.complete()
    return
  }
  await executed.complete()
}

async function awaitReply(ctx: Context, waitId: string, deadline: WaitDeadlineV1, seconds: number): Promise<void> {
  const active = await claimWait(ctx, waitId)
  if (!active) {
    process.stdout.write(`ttt: no reply within ${seconds}s; ${await unreadCount(ctx)} unread.\n`)
    return
  }
  const messages = await waitForArrival(ctx, waitId, deadline, ctx.settings.readMax, auditOf(ctx))
  if (messages === null) {
    await finishWait(ctx, waitId).catch(() => undefined)
    process.stdout.write(`ttt: no reply within ${seconds}s; ${await unreadCount(ctx)} unread.\n`)
    return
  }
  process.stdout.write(`${formatBatch(messages, messages.length, false)}\n`)
}

async function unreadCount(ctx: Context): Promise<number> {
  return (await queryInbox(ctx))?.eligibleUnread ?? 0
}

import { randomUUID } from "node:crypto"

import { MessageKind, MessagePriority, OWNER } from "@ttt/board"
import type { MessageViewV1, WaitDeadlineV1 } from "@ttt/board"

import { MESSAGE_OPTIONS, boundedInt, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../args.ts"
import type { Parsed } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { boundTeammate, closeContext, directory, query, registrationOf, resolveTargets } from "../context.ts"
import { formatBatch, queryInbox, queryStatus, queryThread } from "./inbox.ts"
import { actorInput, auditOf, awaitMail, dispatch, labelOf, shown } from "./messages.ts"
import { notifyOwner } from "./owner.ts"
import { isScratchName } from "./tmux/normalize-window.ts"

const SEND_OPTIONS = { ...MESSAGE_OPTIONS, all: { type: "boolean", default: false }, level: { type: "string" } } as const

/** `ttt send TARGET... | --all`: one target is a message; several, or `--all`, share one group thread. */
export const send: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, SEND_OPTIONS)
  const owner = positionals.some((name) => name.toLowerCase() === OWNER)
  if (owner && (positionals.length > 1 || values.all)) throw usageError("owner is a single target: send it alone")
  if (owner) { await notifyOwner(ctx, values, body); return }
  if (values.level !== undefined) throw usageError("--level is for ttt send owner only")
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
  const group = values.all || targets.length > 1
  await deliver(ctx, group ? { targets, kind: MessageKind.Broadcast, op: "broadcast" } : { targets, kind: MessageKind.Message, op: "send" }, values, body)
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
    const qualified = labelOf(view, ctx.session)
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
    actor: actorInput(ctx),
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
  const priorThread = await overlapHint(ctx, route, payload, targets)
  const executed = await dispatch(ctx, route.op, input, registration)
  const { outcome, bodies } = executed
  const data = (outcome.result as { data: { message: MessageViewV1; wait?: { waitId: string; deadline: WaitDeadlineV1 } } }).data
  const message = shown(data.message, bodies, ctx.session)
  const to = message.recipients.join(", ")
  const thread = route.kind === MessageKind.Reply ? ` (thread ${message.threadId})` : ""
  const listening = data.wait === undefined ? "" : " (delivered directly)"
  if (payload.priority === MessagePriority.Urgent) process.stdout.write(`sent URGENT ${message.messageId} -> ${to}${thread}${listening}\n`)
  else process.stdout.write(`queued ${message.messageId} -> ${to}${thread}${listening}\n`)
  if (priorThread !== null && outcome.outcome === "committed") {
    process.stderr.write(`ttt: note: open thread ${priorThread} already has unread mail to an overlapping recipient; use \`ttt reply ${priorThread}\` for the same work or \`--replace KEY\` for superseding progress updates\n`)
  }
  if (data.wait !== undefined && waitSeconds !== undefined) {
    await awaitReply(ctx, data.wait.waitId, data.wait.deadline, waitSeconds)
    await executed.complete()
    return
  }
  await executed.complete()
}

async function awaitReply(ctx: Context, waitId: string, deadline: WaitDeadlineV1, seconds: number): Promise<void> {
  const messages = await awaitMail(ctx, waitId, deadline, ctx.settings.readMax)
  if (messages === null) {
    process.stdout.write(`ttt: no reply within ${seconds}s; ${await unreadCount(ctx)} unread.\n`)
    return
  }
  process.stdout.write(`${formatBatch(messages, messages.length, false)}\n`)
}

async function overlapHint(
  ctx: Context,
  route: Route,
  payload: Awaited<ReturnType<typeof readMessagePayload>>,
  targets: Awaited<ReturnType<typeof resolveTargets>>,
): Promise<string | null> {
  if (route.op === "reply" || payload.priority === MessagePriority.Urgent || payload.replaceKey !== undefined) return null
  const claimed = new Set(targets.claims.map((claim) => claim.position))
  const resolved = targets.refs.filter((_, index) => !claimed.has(index))
  if (resolved.length === 0) return null
  // The hint is optional: its own connection, so a lookup failure or timeout never poisons the send's socket.
  const hint: Context = { ...ctx, api: null }
  try {
    // A tmux caller counts only through this pane's exact active binding, never by name.
    const bound = ctx.actor === null && ctx.claim !== null ? boundTeammate(ctx.claim, await directory(hint)) : undefined
    const actor = ctx.actor ?? (bound === undefined ? null : { sessionId: bound.sessionId, teammateId: bound.id })
    if (actor === null) return null
    return (await query<{ threadId: string | null }>(hint, { op: "overlap", input: { actor, targets: resolved } })).threadId
  } catch {
    return null
  } finally {
    closeContext(hint)
  }
}

async function unreadCount(ctx: Context): Promise<number> {
  return (await queryInbox(ctx))?.eligibleUnread ?? 0
}

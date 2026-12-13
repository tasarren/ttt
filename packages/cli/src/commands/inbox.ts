import { randomUUID } from "node:crypto"

import { wakeWarningLine } from "@ttt/board"
import type { ActorRef, MessageHeaderV1, MessageViewV1, ObservedResultV1, ReceiptViewV1, RetainedResultV1, ThreadSummaryV1, ThreadsDataV1, WaitPolicyV1 } from "@ttt/board"
import { OptionScope, UserOption } from "@ttt/tmux"

import { boundedInt, parseCommandArgs, splitAtTerminator } from "../args.ts"
import { CliError, errorMessage, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { actorOf, actorOfOptional, query, registrationOf } from "../context.ts"
import { actorInput, auditOf, awaitMail, dispatch, ensureRegistered, labelOf, openWait, shown } from "./messages.ts"
import type { ShownMessage } from "./messages.ts"
import { reply } from "./send.ts"

interface PeekData {
  actor: { sessionId: string; teammateId: string; session: string; teammate: string }
  items: { message: MessageViewV1 | MessageHeaderV1; receipt: ReceiptViewV1 }[]
  unread: number
  matching: number
  remaining: number
  cancelled: number
}

async function queryPeek(ctx: Context, options: { max: number; latest: boolean; headersOnly: boolean }): Promise<PeekData | null> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) return null
  return query<PeekData>(ctx, { op: "peek", input: { actor, max: options.max, latest: options.latest, only: null,
    from: null, headersOnly: options.headersOnly, after: null } })
}

export async function queryInbox(ctx: Context): Promise<{ counts: Record<string, number>; eligibleUnread: number } | null> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) return null
  return query<{ counts: Record<string, number>; eligibleUnread: number }>(ctx, { op: "inbox", input: { actor } })
}

export async function queryStatus(ctx: Context, messageId: string): Promise<{ message: MessageHeaderV1; receipts: { position: number; recipient: { sessionId: string; teammateId: string; session: string; teammate: string }; receipt: ReceiptViewV1 | null }[] }> {
  return query(ctx, { op: "status", input: { messageId, max: 1_000, afterPosition: null } })
}

export async function queryThread(ctx: Context, messageId: string, headersOnly = false): Promise<ThreadSummaryV1 & { messages: (MessageViewV1 | MessageHeaderV1)[] }> {
  return query(ctx, { op: "thread", input: { messageId, max: 1_000, headersOnly, after: null } })
}

async function receiptFor(ctx: Context, messageId: string): Promise<ReceiptViewV1 | undefined> {
  const actor = await actorOf(ctx)
  const status = await queryStatus(ctx, messageId)
  return status.receipts.find((item) => item.recipient.teammateId === actor.teammateId)?.receipt ?? undefined
}

const READ_OPTIONS = {
  max: { type: "string" },
  peek: { type: "boolean", default: false },
  latest: { type: "boolean", default: false },
  "headers-only": { type: "boolean", default: false },
  wait: { type: "boolean", default: false },
  gui: { type: "boolean", default: false },
  count: { type: "boolean", default: false },
  timeout: { type: "string" },
} as const

async function stampGuiSeat(ctx: Context): Promise<void> {
  if (ctx.senderPane === "") return
  try {
    await ctx.tmux.options.set({ scope: OptionScope.Pane, target: ctx.senderPane, key: UserOption.Gui }, "1")
  } catch {
    // A failed stamp only means notification pastes continue; the read itself still works.
  }
}

export const read: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, READ_OPTIONS)
  if (positionals.length > 0) throw usageError("read takes no positional arguments")
  if (values.gui) await stampGuiSeat(ctx)
  if (values.count) {
    if (values.peek || values.latest || values.wait || values["headers-only"] || values.max !== undefined) throw usageError("--count cannot be combined with other read options")
    await ensureRegistered(ctx)
    const self = await actorOfOptional(ctx)
    // Sender warnings go to stderr, so stdout stays one number for scripts.
    if (self !== null) process.stderr.write(await wakeWarnings(ctx, self))
    process.stdout.write(`${(await queryInbox(ctx))?.counts["unread"] ?? 0}\n`)
    return
  }
  const max = boundedInt(values.max, "--max", ctx.settings.readMax, 1_000)
  const headersOnly = values["headers-only"]
  if (values.timeout !== undefined && !values.wait) throw usageError("--timeout needs --wait")
  if (values.wait) {
    if (values.peek || values.latest || headersOnly) throw usageError("--wait cannot be combined with --peek, --latest, or --headers-only")
    const explicit = values.timeout === undefined
      ? undefined
      : boundedInt(values.timeout, "--timeout", ctx.settings.wait.seconds, ctx.settings.wait.maxSeconds)
    const policy: WaitPolicyV1 = { seconds: ctx.settings.wait.seconds, maxSeconds: ctx.settings.wait.maxSeconds, maxIdle: ctx.settings.wait.maxIdle }
    const waitId = randomUUID()
    const registration = registrationOf(ctx)
    const opening = await openWait(ctx, waitId, { timeoutSeconds: explicit ?? null, policy, ...(registration === undefined ? {} : { registration }) })
    if (opening.idle) {
      await opening.complete()
      process.stdout.write(`ttt: nothing arrived after ${ctx.settings.wait.maxIdle} empty waits. End your turn here. Do not run ttt read --wait again. New mail wakes you with a notification.\n`)
      return
    }
    if (opening.deadline !== null) {
      const messages = await awaitMail(ctx, waitId, opening.deadline, max)
      await opening.complete()
      if (messages !== null) {
        process.stdout.write(`${formatBatch(messages, messages.length, false)}\n`)
        return
      }
    }
    const inbox = await queryInbox(ctx)
    process.stdout.write(`ttt: nothing arrived within ${explicit ?? ctx.settings.wait.seconds}s; ${inbox?.eligibleUnread ?? 0} unread.\n`)
    return
  }
  if (values.peek || headersOnly) {
    const data = await queryPeek(ctx, { max, latest: values.latest, headersOnly })
    if (data === null) {
      process.stdout.write(`${headersOnly ? formatHeaders([], 0) : formatBatch([], 0, values.peek)}\n`)
      return
    }
    const messages = data.items.map((item) => shown(item.message, new Map(), ctx.session))
    const note = cancelledNote(data.cancelled)
    process.stdout.write(`${headersOnly ? formatHeaders(messages, data.remaining, note) : formatBatch(messages, data.remaining, values.peek, note)}\n`)
    return
  }
  const registration = registrationOf(ctx)
  const executed = await dispatch(ctx, "read", { actor: actorInput(ctx), max, latest: values.latest, only: null, audit: auditOf(ctx) }, registration)
  const { outcome, bodies } = executed
  const data = (outcome.result as { data: { items: { message: MessageViewV1 }[]; remaining: number; cancelled: number } }).data
  const messages = data.items.map((item) => shown(item.message, bodies, ctx.session))
  process.stdout.write(`${formatBatch(messages, data.remaining, false, cancelledNote(data.cancelled))}\n`)
  await executed.complete()
  process.stdout.write(await openLine(ctx))
}

const OPEN_MAX = 5

/** Newest open threads the caller takes part in, so a reader recovers them without `ttt threads`. */
async function openLine(ctx: Context): Promise<string> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) return ""
  // ponytail: lists threads created in the caller's session only (the `threads` op scope); cross-session threads need `ttt threads --session`.
  const data = await query<ThreadsDataV1>(ctx, { op: "threads", input: { actor, session: ctx.session, state: "open",
    participant: ctx.senderName, poster: null, max: OPEN_MAX, staleMinutes: ctx.settings.staleMinutes } })
  if (data.threads.length === 0) return ""
  const items = data.threads.map((thread) => {
    const peers = thread.participants.filter((p) => p.teammateId !== actor.teammateId).map((p) => p.teammate)
    const title = thread.subject ?? previewBody(thread.fallback ?? "untitled", 40)
    return `${thread.threadId} (${peers.join(", ") || "self"}, ${title})`
  })
  return `open: ${items.join(", ")}${data.remaining > 0 ? `, +${data.remaining} more` : ""}\n`
}

/**
 * REQ-39: one line per message `actor` sent that no route or paste woke within `wake.warnSeconds`. The board
 * marks each line shown, so the next call does not repeat it. A hook passes its binding, so a replaced chat or
 * pane marks nothing, and its byte budget, so lines that do not fit wait for a later call. "" when waking is off
 * or nothing is late.
 */
export async function wakeWarnings(ctx: Context, actor: ActorRef, bindingId: string | null = null, maxBytes: number | null = null): Promise<string> {
  if (!ctx.settings.wake.enabled) return ""
  const { outcome, complete } = await dispatch(ctx, "warnings", { actor, warnSeconds: ctx.settings.wake.warnSeconds, bindingId, maxBytes }, registrationOf(ctx))
  await complete()
  const { actor: self, warnings } = (outcome.result as Extract<RetainedResultV1, { op: "warnings" }>).data
  return warnings.map((warning) => wakeWarningLine(self, warning)).join("")
}

type AckCheck = Extract<ObservedResultV1, { op: "ack-check" }>["data"]
const ACK_OPTIONS = { all: { type: "boolean", default: false } } as const

export const ack: Handler = async(argv, ctx) => {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, ACK_OPTIONS)
  const dashNote = body?.join(" ")
  if (values.all) {
    if (positionals.length > 0) throw usageError("usage: ttt ack --all [-- NOTE]")
    await ackAll(ctx, dashNote)
    return
  }
  const [messageId, ...bareNote] = positionals
  if (messageId === undefined) throw usageError("usage: ttt ack MESSAGE_ID [-- NOTE]")
  const note = [...bareNote, ...(body ?? [])].join(" ") || null
  const prior = await receiptFor(ctx, messageId).catch(() => undefined)
  // A repeated ack (common after a context compression) changes nothing and sends no note.
  if (prior?.state === "acked") { process.stdout.write(`already acked ${messageId}\n`); return }
  const wasUnread = prior?.state === "unread"
  // Ack is for messages that need no reply. When the caller holds an ackable receipt for an unanswered one,
  // the note becomes its reply, sent first so a failed ack never loses the answer. A failed check stops here.
  const check = await query<AckCheck>(ctx, { op: "ack-check", input: { actor: await actorOf(ctx), messageId } })
  const owed = check.owed ? check.sender.teammate : null
  if (owed !== null) {
    if (note === null) throw new CliError(`${messageId} from ${owed} expects a reply; ack does not answer it. Use: ttt reply ${messageId} -- 'MESSAGE'`)
    await reply([messageId, "--", note], ctx)
  }
  await dispatch(ctx, "ack", { actor: actorInput(ctx), messageId, note, audit: auditOf(ctx) }, registrationOf(ctx)).catch((error: unknown) => {
    if (owed === null) throw error
    const reason = errorMessage(error)
    const code = error instanceof CliError ? error.exitCode : 1
    // Exit 3: the ack may have committed; its retained envelope resolves through `ttt recover`.
    if (code === 3) throw new CliError(`your note was sent as the reply to ${messageId}; the ack outcome is unknown: ${reason}`, 3)
    throw new CliError(`your note was sent as the reply to ${messageId}, but the ack failed: ${reason}. Run ttt ack ${messageId} again; it will not resend the reply.`, code)
  }).then(async(executed) => {
    if (wasUnread) process.stderr.write("ttt: acked without read; the body was never marked read.\n")
    process.stdout.write(`acked ${messageId}\n`)
    if (owed !== null) process.stderr.write(`ttt: ${messageId} expected a reply; your note was sent as a reply. Next time use: ttt reply ${messageId} -- 'MESSAGE' (ack is for messages marked reply: none needed).\n`)
    await executed.complete()
  })
}

async function ackAll(ctx: Context, note: string | undefined): Promise<void> {
  let previousRequestId: string | null = null
  let any = false
  let skipped = 0
  for (;;) {
    const input = { actor: actorInput(ctx), note: note ?? null, audit: auditOf(ctx), previousRequestId }
    const { outcome, request, complete } = await dispatch(ctx, "ack-all", input, registrationOf(ctx))
    const data = (outcome.result as Extract<RetainedResultV1, { op: "ack-all" }>).data
    for (const receipt of data.receipts) process.stdout.write(`acked ${receipt.messageId}\n`)
    const owed = data.skipped ?? []
    for (const id of owed) process.stderr.write(`ttt: skipped ${id}: it expects a reply. Use: ttt reply ${id} -- 'MESSAGE'\n`)
    await complete()
    any ||= data.receipts.length > 0
    skipped += owed.length
    if (data.cursor === null) break
    previousRequestId = request.requestId
  }
  if (!any && skipped === 0) process.stdout.write("ttt: nothing to ack.\n")
  if (skipped > 0) throw new CliError(`${skipped} message(s) still expect a reply; ack --all does not answer them.`)
}

const THREAD_OPTIONS = {
  "headers-only": { type: "boolean", default: false },
  full: { type: "boolean", default: false },
  title: { type: "string" },
  close: { type: "boolean", default: false },
  reopen: { type: "boolean", default: false },
} as const

export const thread: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, THREAD_OPTIONS)
  const [messageId, ...extra] = positionals
  if (messageId === undefined || extra.length > 0) throw usageError("usage: ttt thread MESSAGE_ID [--title TEXT | --close | --reopen] [--headers-only | --full]")
  const actions = [values.title !== undefined, values.close, values.reopen].filter(Boolean).length
  if (actions > 1) throw usageError("use only one of --title, --close, or --reopen")
  if (actions > 0 && (values["headers-only"] || values.full)) throw usageError("--headers-only and --full show a thread and cannot change it")
  if (values["headers-only"] && values.full) throw usageError("use only one of --headers-only or --full")
  if (values.title !== undefined && !values.title.trim()) throw usageError("--title cannot be empty")
  if (actions === 0) {
    const result = await queryThread(ctx, messageId, values["headers-only"])
    const messages = result.messages.map((item) => shown(item, new Map(), ctx.session))
    const members = [...new Set(messages.flatMap((message) => [message.from, ...message.recipients]))]
    // Default: earlier messages as header lines, the newest in full; --full shows every body and receipt.
    const full = values.full ? messages : messages.slice(-1)
    const formatted = values["headers-only"]
      ? formatThreadHeaders(messages, members, result.subject, result.state)
      : formatThread(messages, members, result.subject, result.state, await receiptLines(ctx, full), new Set(full))
    process.stdout.write(`${formatted}\n`)
    return
  }
  const action = values.title !== undefined ? "title" : values.close ? "close" : "reopen"
  const title = action === "title" ? values.title!.trim() : null
  const executed = await dispatch(ctx, "thread-update", { actor: actorInput(ctx), threadId: messageId, action, title }, registrationOf(ctx))
  const data = (executed.outcome.result as { data: { thread: ThreadSummaryV1; changed: boolean } }).data
  const text = action === "title"
    ? `thread ${messageId} title: ${data.thread.subject}${data.changed ? "" : " (unchanged)"}`
    : action === "close" ? (data.changed ? `closed ${messageId}` : `${messageId} is already closed`)
      : (data.changed ? `reopened ${messageId}` : `${messageId} is already open`)
  process.stdout.write(`${text}\n`)
  await executed.complete()
}

/**
 * Each message's receipt lines, keyed by message ID (was `ttt status`).
 * ponytail: one status query per message; a thread-wide receipts query when threads grow past ~100 messages.
 */
async function receiptLines(ctx: Context, messages: ShownMessage[]): Promise<Map<string, string[]>> {
  const lines = new Map<string, string[]>()
  for (const message of messages) {
    const result = await queryStatus(ctx, message.messageId)
    const receipts = result.receipts.flatMap((item) => item.receipt === null ? [] : [{ ...item.receipt, recipient: labelOf(item.recipient, ctx.session) }])
    lines.set(message.messageId, receiptLinesOf(message, receipts))
  }
  return lines
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

function previewBody(body: string, maxChars = 120): string {
  const first = body.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? ""
  return first.length > maxChars ? `${first.slice(0, maxChars)}…` : first
}

export function shortStamp(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  const date = new Date(time)
  const pad = (n: number): string => `${n}`.padStart(2, "0")
  return `${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
}

function messageTags(message: ShownMessage, includeReplyExpected: boolean): string[] {
  return [
    ...(message.subject ? [`subj: ${message.subject}`] : []),
    ...(includeReplyExpected ? [message.replyExpected ? "needs reply" : "no-reply"] : []),
    ...(message.inReplyTo ? [`re: ${message.inReplyTo}`] : []),
    ...(message.replaceKey ? [`replace: ${message.replaceKey}`] : []),
  ]
}

function emptyLine(extraInfo?: string): string {
  return extraInfo ? `ttt: no unread messages (${extraInfo}).` : "ttt: no unread messages."
}

function cancelledNote(cancelled: number): string | undefined {
  return cancelled > 0 ? `${cancelled} cancelled` : undefined
}

function formatHeaders(messages: ShownMessage[], remaining: number, extraInfo?: string): string {
  if (messages.length === 0) return emptyLine(extraInfo)
  const lines = [`ttt: ${plural(messages.length, "message")} (headers; still unread)`]
  messages.forEach((message, index) => {
    const tags = messageTags(message, true)
    lines.push(
      `[${index + 1}/${messages.length}] ${message.from} ${message.messageId}${tags.length > 0 ? ` (${tags.join("; ")})` : ""}`,
      `  ${previewBody(message.body)}`,
    )
  })
  lines.push(remainingLine(messages.length, remaining, true))
  return lines.join("\n")
}

function remainingLine(shown: number, remaining: number, peek: boolean): string {
  if (peek && remaining > shown) return `${plural(shown, "message")} shown of ${plural(remaining, "unread message")} (still unread).`
  if (!peek && shown > 0 && remaining > 0) return `${plural(shown, "message")} shown, ${plural(remaining, "unread message")} still unread.`
  return `${plural(remaining, "unread message")} remain${remaining === 1 ? "s" : ""}.`
}

export function formatBatch(messages: ShownMessage[], remaining: number, peek: boolean, extraInfo?: string): string {
  if (messages.length === 0) return emptyLine(extraInfo)
  const lines = [`ttt: ${plural(messages.length, "message")}${peek ? " (peek; still unread)" : ""}`]
  messages.forEach((message, index) => {
    const reply = message.replyExpected ? `reply: ttt reply ${message.messageId} -- 'MESSAGE'` : "reply: none needed"
    const tags = messageTags(message, false)
    lines.push(
      "",
      `[${index + 1}/${messages.length}] ${message.from} ${message.messageId}  ${reply}`,
      ...(tags.length > 0 ? [`(${tags.join("; ")})`] : []),
      message.body,
      "---",
    )
  })
  lines.push(remainingLine(messages.length, remaining, peek))
  return lines.join("\n")
}

/** One `RECIPIENT: STATE  stamps` line per recipient; stamps: q queued, n notified, r read, a acked. */
function receiptLinesOf(message: ShownMessage, receipts: (ReceiptViewV1 & { recipient: string })[]): string[] {
  const byRecipient = new Map(receipts.map((receipt) => [receipt.recipient, receipt]))
  const lines: string[] = []
  for (const recipient of message.recipients) {
    const receipt = byRecipient.get(recipient)
    if (!receipt) { lines.push(`${recipient}: missing receipt`); continue }
    const foreign = [receipt.readBy, receipt.ackedBy, receipt.cancelledBy].find((actor) => actor && actor.window !== recipient)?.window
    const stamps = [
      `q ${shortStamp(receipt.enqueuedAt)}`,
      ...(receipt.notifiedAt ? [`n ${shortStamp(receipt.notifiedAt)}`] : []),
      ...(receipt.readAt ? [`r ${shortStamp(receipt.readAt)}`] : []),
      ...(receipt.ackedAt ? [`a ${shortStamp(receipt.ackedAt)}`] : []),
      ...(receipt.cancelledAt ? [`cancelled ${shortStamp(receipt.cancelledAt)}`] : []),
      ...(receipt.ackNote ? [`note ${JSON.stringify(receipt.ackNote)}`] : []),
      ...(foreign ? [`by ${foreign}`] : []),
      ...(receipt.supersededBy ? [`superseded by ${receipt.supersededBy}`] : []),
      ...((!receipt.supersededBy && receipt.supersededAt) || (receipt.state === "unread" && message.expiresAt !== null && message.expiresAt <= new Date().toISOString()) ? ["expired"] : []),
    ]
    lines.push(`${recipient}: ${receipt.state}  ${stamps.join("  ")}`)
  }
  return lines
}

function topicOf(root: ShownMessage, subject: string | null = null): string {
  const title = subject ?? root.subject ?? null
  if (title !== null) return title
  const preview = previewBody(root.body, 80)
  return preview === "" ? "untitled" : `untitled: ${preview}`
}

/** Messages in `full` show body, reply hint and receipts; the rest show one header line with a preview. */
function formatThread(messages: ShownMessage[], members: string[], subject: string | null, state: string, receipts: Map<string, string[]>, full: Set<ShownMessage>): string {
  const first = messages[0]
  if (!first) return "ttt: empty thread."
  const lines = [`thread ${first.threadId} (${plural(messages.length, "message")}) topic: ${topicOf(first, subject)} state: ${state} members: ${members.join(", ")}`,
    "receipt stamps: q queued, n notified, r read, a acked"]
  for (const message of messages) {
    const header = `${shortStamp(message.timestamp)} ${message.from} -> ${message.recipients.join(", ")} [${message.messageId}]${message.inReplyTo ? ` re: ${message.inReplyTo}` : ""}`
    if (!full.has(message)) { lines.push(`${header}: ${previewBody(message.body, 80)}`); continue }
    const reply = message.replyExpected ? `reply: ttt reply ${message.messageId} -- 'MESSAGE'` : "reply: none needed"
    lines.push("", header, reply, message.body, ...(receipts.get(message.messageId) ?? []).map((line) => `  ${line}`), "---")
  }
  if (full.size < messages.length) lines.push(`${plural(messages.length - full.size, "earlier message")} shown as headers; full history: ttt thread ${first.threadId} --full`)
  return lines.join("\n")
}

function formatThreadHeaders(messages: ShownMessage[], members: string[], subject: string | null = null, state = "open"): string {
  const first = messages[0]
  if (!first) return "ttt: empty thread."
  const lines = [`thread ${first.threadId} (${plural(messages.length, "message")}) topic: ${topicOf(first, subject)} state: ${state} members: ${members.join(", ")} (headers)`]
  messages.forEach((message, index) => {
    const reply = message.replyExpected ? `reply: ttt reply ${message.messageId} -- 'MESSAGE'` : "reply: none needed"
    lines.push(`[${index + 1}/${messages.length}] ${shortStamp(message.timestamp)} ${message.from} [${message.messageId}]`, `  ${previewBody(message.body)}`, `  ${reply}`)
  })
  return lines.join("\n")
}

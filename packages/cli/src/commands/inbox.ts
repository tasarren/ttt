import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"

import { WarningRepository } from "@ttt/board"
import { boundedInt, cliCommand, usageError, wakePath } from "@ttt/core"
import type { ActorRef, MessageHeaderV1, MessageViewV1, ReceiptViewV1, RetainedResultV1, ThreadSummaryV1, ThreadsDataV1, WaitPolicyV1 } from "@ttt/core"
import type { Command } from "commander"

import { actorOfOptional, query, registrationOf } from "../context.ts"
import type { CliScopes, Context } from "../context.ts"
import { COMMAND_USAGE } from "./usage.ts"
import { actorInput, auditOf, awaitMail, dispatch, ensureRegistered, labelOf, openWait, shown } from "./messages.ts"
import type { ShownMessage } from "./messages.ts"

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

interface ReadOptions {
  max?: string
  peek: boolean
  latest: boolean
  headersOnly: boolean
  wait: boolean
  gui: boolean
  count: boolean
  timeout?: string
}

export function readCommand(scopes: CliScopes): Command {
  return cliCommand("read", COMMAND_USAGE.read, "read your mail")
    .option("--max <count>")
    .option("--peek", "", false)
    .option("--latest", "", false)
    .option("--headers-only", "", false)
    .option("--wait", "", false)
    .option("--gui", "", false)
    .option("--count", "", false)
    .option("--timeout <seconds>")
    .action(async(options: ReadOptions) => {
      await scopes.caller((ctx) => read(ctx, options))
    })
}

async function stampGuiSeat(ctx: Context): Promise<void> {
  if (ctx.senderPane === "") return
  try {
    ctx.bus.emit("cli.read.gui", { paneId: ctx.senderPane, session: ctx.session })
  } catch {
    // A failed stamp only means notification pastes continue; the read itself still works.
  }
}

async function read(ctx: Context, values: ReadOptions): Promise<void> {
  if (values.gui) await stampGuiSeat(ctx)
  if (values.count) {
    if (values.peek || values.latest || values.wait || values.headersOnly || values.max !== undefined) {
      throw usageError("--count cannot be combined with other read options")
    }
    await ensureRegistered(ctx)
    const self = await actorOfOptional(ctx)
    // Sender warnings go to stderr, so stdout stays one number for scripts.
    if (self !== null) process.stderr.write(await wakeWarnings(ctx, self))
    process.stdout.write(`${(await queryInbox(ctx))?.counts["unread"] ?? 0}\n`)
    return
  }
  const max = boundedInt(values.max, "--max", ctx.settings.readMax, 1_000)
  const headersOnly = values.headersOnly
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

/**
 * Newest open threads the caller takes part in, so a reader recovers them without `ttt threads`. Printed only when
 * the text changed since this teammate's last read: a hash file per teammate in the home's wake folder.
 * ponytail: one small file per teammate, never cleaned; a lost write only prints the line once more.
 */
async function openLine(ctx: Context): Promise<string> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) return ""
  // ponytail: lists threads created in the caller's session only (the `threads` op scope); cross-session threads need `ttt threads --session`.
  const data = await query<ThreadsDataV1>(ctx, { op: "threads", input: { actor, session: ctx.session, state: "open",
    participant: ctx.senderName, poster: null, max: OPEN_MAX, staleMinutes: ctx.settings.staleMinutes } })
  const items = data.threads.map((thread) => {
    const peers = thread.participants.filter((p) => p.teammateId !== actor.teammateId).map((p) => p.teammate)
    return `${threadLabel(thread.ref, thread.threadId, thread.subject)} (${peers.join(", ") || "self"})`
  })
  const line = items.length === 0 ? "" : `open: ${items.join(", ")}${data.remaining > 0 ? `, +${data.remaining} more` : ""}\n`
  const file = wakePath(ctx.settings.home, `open-${actor.teammateId}`)
  const hash = createHash("sha256").update(line).digest("hex")
  if (await readFile(file, "utf8").catch(() => "") === hash) return ""
  await mkdir(wakePath(ctx.settings.home), { recursive: true })
  await writeFile(file, hash).catch(() => undefined)
  return line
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
  return warnings.map((warning) => WarningRepository.line(self, warning)).join("")
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

export function previewBody(body: string, maxChars = 120): string {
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

/** Local `HH:MM` plus the age at print time: `23:37 (47s ago)`. The absolute time keeps a stored wake text right later. */
function when(iso: string, now: number): string {
  const at = new Date(iso)
  const pad = (n: number): string => `${n}`.padStart(2, "0")
  const seconds = Math.max(0, Math.round((now - at.getTime()) / 1000))
  const age = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : seconds < 86_400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86_400)}d`
  return `${pad(at.getHours())}:${pad(at.getMinutes())} (${age} ago)`
}

/** `T20261217-4 cache work`: the short thread ID and its name; a message stored before short IDs shows its stored IDs. */
export function threadLabel(ref: string | null | undefined, id: string, name: string | null | undefined): string {
  return name ? `${ref ?? id} ${name}` : ref ?? id
}

/** `T20261217-4 cache work · Senior T20261217-4.3 · 23:37 (47s ago) · reply needed` */
export function messageHeader(message: ShownMessage, now = Date.now()): string {
  return [threadLabel(message.threadRef, message.threadId, message.threadName ?? message.subject), `${message.from} ${message.ref ?? message.messageId}`,
    when(message.timestamp, now), ...(message.replyExpected ? ["reply needed"] : [])].join(" · ")
}

function emptyLine(extraInfo?: string): string {
  return extraInfo ? `ttt: no unread messages (${extraInfo}).` : "ttt: no unread messages."
}

function cancelledNote(cancelled: number): string | undefined {
  return cancelled > 0 ? `${cancelled} cancelled` : undefined
}

function formatHeaders(messages: ShownMessage[], remaining: number, extraInfo?: string): string {
  if (messages.length === 0) return emptyLine(extraInfo)
  const lines = messages.flatMap((message) => [messageHeader(message), `  ${previewBody(message.body)}`])
  lines.push(`ttt: headers only; ${plural(messages.length + remaining, "message")} still unread.`)
  return lines.join("\n")
}

/** Each message as its header and full body, `---` between; a last line only when more unread mail waits. */
export function formatBatch(messages: ShownMessage[], remaining: number, peek: boolean, extraInfo?: string): string {
  if (messages.length === 0) return emptyLine(extraInfo)
  const now = Date.now()
  const lines = [messages.map((message) => `${messageHeader(message, now)}\n${message.body}`).join("\n---\n")]
  if (remaining > 0) lines.push(`ttt: ${plural(remaining, "more unread message")}; run ttt read.`)
  if (peek) lines.push("ttt: peek; these stay unread.")
  return lines.join("\n")
}

/** One `RECIPIENT: STATE  stamps` line per recipient; stamps: q queued, n notified, r read, a acked (before v0.2.4). */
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

/**
 * Each message's receipt lines, keyed by message ID.
 * ponytail: one status query per message; a thread-wide receipts query when threads grow past ~100 messages.
 */
export async function receiptLines(ctx: Context, messages: ShownMessage[]): Promise<Map<string, string[]>> {
  const lines = new Map<string, string[]>()
  for (const message of messages) {
    const result = await queryStatus(ctx, message.messageId)
    const receipts = result.receipts.flatMap((item) => item.receipt === null ? [] : [{ ...item.receipt, recipient: labelOf(item.recipient, ctx.session) }])
    lines.set(message.messageId, receiptLinesOf(message, receipts))
  }
  return lines
}

/** One line for a message shown without its body: `T20261217-4.3 Senior 23:37 (47s ago) · reply needed: first line`. */
function briefLine(message: ShownMessage, now: number): string {
  return `${message.ref ?? message.messageId} ${message.from} ${when(message.timestamp, now)}${message.replyExpected ? " · reply needed" : ""}: ${previewBody(message.body, 80)}`
}

type ThreadHead = { threadId: string; ref: string | null; subject: string | null; state: string }

/** Messages in `full` show header, body and receipts (`---` between); the rest one brief line each. */
export function formatThread(thread: ThreadHead, messages: ShownMessage[], receipts: Map<string, string[]> | null, full: Set<ShownMessage>): string {
  if (messages.length === 0) return "ttt: empty thread."
  const now = Date.now()
  const members = [...new Set(messages.flatMap((message) => [message.from, ...message.recipients]))]
  const lines = [`${threadLabel(thread.ref, thread.threadId, thread.subject)} · ${thread.state} · ${members.join(", ")} · ${plural(messages.length, "message")}`]
  let previous: "brief" | "full" | null = null
  for (const message of messages) {
    if (!full.has(message)) { lines.push(briefLine(message, now)); previous = "brief"; continue }
    if (previous === "full") lines.push("---")
    lines.push(messageHeader(message, now), message.body, ...(receipts?.get(message.messageId) ?? []).map((line) => `  ${line}`))
    previous = "full"
  }
  if (receipts !== null && full.size < messages.length) lines.push(`ttt: ${plural(messages.length - full.size, "earlier message")} as one line; all bodies: ttt thread ${thread.ref ?? thread.threadId} --full`)
  return lines.join("\n")
}

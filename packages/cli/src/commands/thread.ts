import { SHORT_ID_RE } from "@ttt/board"
import type { ThreadSummaryV1 } from "@ttt/board"

import { MESSAGE_OPTIONS, parseCommandArgs, splitAtTerminator } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { registrationOf } from "../context.ts"
import { formatThread, queryStatus, queryThread, receiptLines, threadLabel } from "./inbox.ts"
import { actorInput, dispatch, labelOf, shown } from "./messages.ts"
import { deliver } from "./send.ts"

const USAGE = "usage: ttt thread new NAME --with A,B [--to A] [options] -- MESSAGE | ttt thread ID [send|add|reply] ..."
const TO = { to: { type: "string" } } as const
const VIEW_OPTIONS = {
  "headers-only": { type: "boolean", default: false },
  full: { type: "boolean", default: false },
  title: { type: "string" },
  name: { type: "string" },
  close: { type: "boolean", default: false },
  reopen: { type: "boolean", default: false },
} as const

const names = (list: string | undefined): string[] => (list ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "")

/**
 * `ttt thread`: open a named thread, post into one, reply to one message, add a teammate, or show and change a
 * thread. IDs only, never names: `T20261217-4` is a thread, `T20261217-4.3` its third message; the stored
 * `ttt-...` IDs still work.
 */
export const thread: Handler = async(argv, ctx) => {
  const [id, verb, ...rest] = argv
  if (id === undefined) throw usageError(USAGE)
  if (id === "new") { await newThread(argv.slice(1), ctx); return }
  switch (verb) {
    case "reply": await replyTo(ctx, id, rest); return
    case "send": await post(ctx, id, rest); return
    case "add": await add(ctx, id, rest); return
    default: await view(ctx, id, argv.slice(1))
  }
}

async function newThread(argv: string[], ctx: Context): Promise<void> {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, { ...MESSAGE_OPTIONS, ...TO, with: { type: "string" } })
  const [name, ...extra] = positionals
  const members = names(values.with)
  if (name === undefined || !name.trim() || extra.length > 0 || members.length === 0) throw usageError("usage: ttt thread new NAME --with A,B [--to A] [options] -- MESSAGE")
  const to = values.to === undefined ? members : names(values.to)
  const lower = new Set(members.map((member) => member.toLowerCase()))
  if (to.length === 0 || to.some((target) => !lower.has(target.toLowerCase()))) throw usageError("--to names must be among --with")
  const root = await deliver(ctx, { targets: to, subject: name.trim() }, values, body)
  // Participants come from messages: the others join through one no-reply note each, like `add`.
  const rest = members.filter((member) => !to.some((target) => target.toLowerCase() === member.toLowerCase()))
  if (rest.length > 0) await addNote(ctx, root.threadId, rest)
}

/** `ID.M reply`: to that message's sender; `--all` the whole thread; `--to A,B` a subset of its participants. */
async function replyTo(ctx: Context, id: string, argv: string[]): Promise<void> {
  if (SHORT_ID_RE.test(id) && !id.includes(".")) throw usageError(`reply needs a message: ttt thread ${id}.M reply -- MESSAGE`)
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, { ...MESSAGE_OPTIONS, ...TO, all: { type: "boolean", default: false }, reopen: { type: "boolean", default: false } })
  if (positionals.length > 0) throw usageError("usage: ttt thread ID.M reply [--all | --to A,B] [options] -- MESSAGE")
  if (values.all && values.to !== undefined) throw usageError("use only one of --all or --to")
  const status = await queryStatus(ctx, id)
  const original = status.message
  let targets: string[]
  let audience: "sender" | "thread" | "explicit"
  if (values.to !== undefined) { targets = names(values.to); audience = "explicit" }
  else if (values.all) { targets = await participants(ctx, original.messageId); audience = "thread" }
  else { targets = [labelOf(original.sender, ctx.session)]; audience = "sender" }
  targets = targets.filter((target) => target.toLowerCase() !== ctx.senderName.toLowerCase())
  if (targets.length === 0) throw new CliError(`message ${id} has no reply audience other than yourself`)
  await deliver(ctx, { targets, inReplyTo: original.messageId, audience, ...(values.reopen ? { reopen: true } : {}) }, values, body)
}

/** `ID send`: a new point to every participant, or `--to` a subset; not a reply. */
async function post(ctx: Context, id: string, argv: string[]): Promise<void> {
  const { head, body } = splitAtTerminator(argv)
  const { values, positionals } = parseCommandArgs(head, { ...MESSAGE_OPTIONS, ...TO })
  if (positionals.length > 0) throw usageError("usage: ttt thread ID send [--to A,B] [options] -- MESSAGE")
  const found = await queryThread(ctx, id, true)
  const targets = values.to === undefined ? await participants(ctx, found.threadId) : names(values.to)
  if (targets.length === 0) throw new CliError(`thread ${id} has no participant other than yourself`)
  await deliver(ctx, { targets, thread: found.threadId }, values, body)
}

/** `ID add NAME...`: each newcomer gets one no-reply note, so participants stay derived from messages. */
async function add(ctx: Context, id: string, argv: string[]): Promise<void> {
  if (argv.length === 0 || argv.some((name) => name.startsWith("-"))) throw usageError("usage: ttt thread ID add NAME...")
  await addNote(ctx, (await queryThread(ctx, id, true)).threadId, argv)
}

async function addNote(ctx: Context, threadId: string, newcomers: string[]): Promise<void> {
  const values = parseCommandArgs(["--no-reply"], MESSAGE_OPTIONS).values
  await deliver(ctx, { targets: newcomers, thread: threadId }, values, [`added by ${ctx.senderName}`])
}

/** Every participant but the caller, in order of first appearance (the order the board checks). */
async function participants(ctx: Context, id: string): Promise<string[]> {
  const found = await queryThread(ctx, id, true)
  const all = found.messages.flatMap((message) => [message.sender, ...message.recipients].map((who) => labelOf(who, ctx.session)))
  return [...new Set(all)].filter((name) => name.toLowerCase() !== ctx.senderName.toLowerCase())
}

async function view(ctx: Context, id: string, argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, VIEW_OPTIONS)
  if (positionals.length > 0) throw usageError(USAGE)
  const title = values.title ?? values.name
  if (values.title !== undefined && values.name !== undefined) throw usageError("use only one of --title or --name")
  const actions = [title !== undefined, values.close, values.reopen].filter(Boolean).length
  if (actions > 1) throw usageError("use only one of --name, --close, or --reopen")
  if (actions > 0 && (values["headers-only"] || values.full)) throw usageError("--headers-only and --full show a thread and cannot change it")
  if (values["headers-only"] && values.full) throw usageError("use only one of --headers-only or --full")
  if (title !== undefined && !title.trim()) throw usageError("--name cannot be empty")
  if (actions === 0) {
    const result = await queryThread(ctx, id, values["headers-only"])
    const messages = result.messages.map((item) => shown(item, new Map(), ctx.session))
    // Default: earlier messages as one line each, the newest in full with receipts; --full shows every body.
    const full = values["headers-only"] ? [] : values.full ? messages : messages.slice(-1)
    const receipts = values["headers-only"] ? null : await receiptLines(ctx, full)
    process.stdout.write(`${formatThread(result, messages, receipts, new Set(full))}\n`)
    return
  }
  const action = title !== undefined ? "title" : values.close ? "close" : "reopen"
  const executed = await dispatch(ctx, "thread-update", { actor: actorInput(ctx), threadId: id, action, title: title?.trim() ?? null }, registrationOf(ctx))
  const data = (executed.outcome.result as { data: { thread: ThreadSummaryV1; changed: boolean } }).data
  const label = threadLabel(data.thread.ref, data.thread.threadId, data.thread.subject)
  const text = action === "title" ? `named ${label}${data.changed ? "" : " (unchanged)"}`
    : action === "close" ? (data.changed ? `closed ${label}` : `${label} is already closed`)
      : (data.changed ? `reopened ${label}` : `${label} is already open`)
  process.stdout.write(`${text}\n`)
  await executed.complete()
}

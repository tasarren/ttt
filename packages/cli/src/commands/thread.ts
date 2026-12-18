import { cliCommand, commandBody, runCommand, withMessageOptions } from "@ttt/cli-kit"
import type { MessageOptions } from "@ttt/cli-kit"
import { CliError, SHORT_ID_RE, usageError } from "@ttt/core"
import type { ThreadSummaryV1 } from "@ttt/core"
import type { Command } from "commander"

import type { CliContext, CliScopes } from "../cli-context.ts"
import { registrationOf } from "../request-builder.ts"
import { formatThread, queryStatus, queryThread, receiptLines, threadLabel } from "./inbox.ts"
import { actorInput, dispatch, labelOf, shown } from "./messages.ts"
import { deliver } from "./send.ts"
import { COMMAND_USAGE } from "./usage.ts"

const NEW_USAGE = "usage: ttt thread new NAME --with A,B [--to A] [options] -- MESSAGE"
const REPLY_USAGE = "usage: ttt thread ID.M reply [--all | --to A,B] [options] -- MESSAGE"
const SEND_USAGE = "usage: ttt thread ID send [--to A,B] [options] -- MESSAGE"
const ADD_USAGE = "usage: ttt thread ID add NAME..."

interface ViewOptions {
  headersOnly: boolean
  full: boolean
  title?: string
  name?: string
  close: boolean
  reopen: boolean
}

interface ReplyOptions extends MessageOptions {
  to?: string
  all?: boolean
  reopen?: boolean
}

const names = (list: string | undefined): string[] => (list ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "")

/** The message to send: ACTION gets COMMAND's operands, options and the words after `--`. */
function messageVerb<Options extends MessageOptions>(
  name: string,
  usage: string,
  action: (operands: string[], options: Options, body: string[] | undefined) => Promise<void>,
): Command {
  const command = withMessageOptions(cliCommand(name, usage)).option("--to <names>").argument("[operands...]")
  return command.action(async() => {
    const { operands, body } = commandBody(command)
    await action(operands, command.opts<Options>(), body)
  })
}

/**
 * `ttt thread`: open a named thread, post into one, reply to one message, add a teammate, or show and change a
 * thread. IDs only, never names: `T20261217-4` is a thread, `T20261217-4.3` its third message; the stored
 * `ttt-...` IDs still work. The verb follows the ID, so the rest of the line is parsed once the ID is known.
 */
export function threadCommand(scopes: CliScopes): Command {
  return cliCommand("thread", COMMAND_USAGE.thread, "named threads: open, post, reply, add, show, close")
    .argument("<id>")
    .argument("[words...]")
    .passThroughOptions()
    .allowUnknownOption()
    .action(async(id: string, words: string[]) => {
      if (id === "new") {
        await runCommand(newThreadVerb(scopes), words)
        return
      }
      const [verb, ...rest] = words
      switch (verb) {
        case "reply": await runCommand(replyVerb(scopes, id), rest); return
        case "send": await runCommand(sendVerb(scopes, id), rest); return
        case "add": await runCommand(addVerb(scopes, id), rest); return
        default: await runCommand(viewVerb(scopes, id), words)
      }
    })
}

function newThreadVerb(scopes: CliScopes): Command {
  return messageVerb<ReplyOptions & { with?: string }>("new", NEW_USAGE, async(operands, options, body) => {
    await scopes.caller((ctx) => newThread(ctx, operands, options, body))
  }).option("--with <names>")
}

function replyVerb(scopes: CliScopes, id: string): Command {
  return messageVerb<ReplyOptions>("reply", REPLY_USAGE, async(operands, options, body) => {
    if (operands.length > 0) throw usageError(REPLY_USAGE)
    await scopes.caller((ctx) => replyTo(ctx, id, options, body))
  }).option("--all").option("--reopen")
}

function sendVerb(scopes: CliScopes, id: string): Command {
  return messageVerb<ReplyOptions>("send", SEND_USAGE, async(operands, options, body) => {
    if (operands.length > 0) throw usageError(SEND_USAGE)
    await scopes.caller((ctx) => post(ctx, id, options, body))
  })
}

function addVerb(scopes: CliScopes, id: string): Command {
  return cliCommand("add", ADD_USAGE).argument("<names...>").action(async(newcomers: string[]) => {
    await scopes.caller(async(ctx) => {
      await addNote(ctx, (await queryThread(ctx, id, true)).threadId, newcomers)
    })
  })
}

function viewVerb(scopes: CliScopes, id: string): Command {
  return cliCommand("thread", COMMAND_USAGE.thread)
    .option("--headers-only", "", false)
    .option("--full", "", false)
    .option("--title <text>")
    .option("--name <text>")
    .option("--close", "", false)
    .option("--reopen", "", false)
    .action(async(options: ViewOptions) => {
      await scopes.caller((ctx) => view(ctx, id, options))
    })
}

async function newThread(ctx: CliContext, operands: string[], values: ReplyOptions & { with?: string }, body: string[] | undefined): Promise<void> {
  const [name, ...extra] = operands
  const members = names(values.with)
  if (name === undefined || !name.trim() || extra.length > 0 || members.length === 0) throw usageError(NEW_USAGE)
  const to = values.to === undefined ? members : names(values.to)
  const lower = new Set(members.map((member) => member.toLowerCase()))
  if (to.length === 0 || to.some((target) => !lower.has(target.toLowerCase()))) throw usageError("--to names must be among --with")
  const root = await deliver(ctx, { targets: to, subject: name.trim() }, values, body)
  // Participants come from messages: the others join through one no-reply note each, like `add`.
  const rest = members.filter((member) => !to.some((target) => target.toLowerCase() === member.toLowerCase()))
  if (rest.length > 0) await addNote(ctx, root.threadId, rest)
}

/** `ID.M reply`: to that message's sender; `--all` the whole thread; `--to A,B` a subset of its participants. */
async function replyTo(ctx: CliContext, id: string, values: ReplyOptions, body: string[] | undefined): Promise<void> {
  if (SHORT_ID_RE.test(id) && !id.includes(".")) throw usageError(`reply needs a message: ttt thread ${id}.M reply -- MESSAGE`)
  if (values.all === true && values.to !== undefined) throw usageError("use only one of --all or --to")
  const status = await queryStatus(ctx, id)
  const original = status.message
  let targets: string[]
  let audience: "sender" | "thread" | "explicit"
  if (values.to !== undefined) { targets = names(values.to); audience = "explicit" }
  else if (values.all === true) { targets = await participants(ctx, original.messageId); audience = "thread" }
  else { targets = [labelOf(original.sender, ctx.session)]; audience = "sender" }
  targets = targets.filter((target) => target.toLowerCase() !== ctx.senderName.toLowerCase())
  if (targets.length === 0) throw new CliError(`message ${id} has no reply audience other than yourself`)
  const reopen = values.reopen === true ? { reopen: true } : {}
  await deliver(ctx, { targets, inReplyTo: original.messageId, audience, ...reopen }, values, body)
}

/** `ID send`: a new point to every participant, or `--to` a subset; not a reply. */
async function post(ctx: CliContext, id: string, values: ReplyOptions, body: string[] | undefined): Promise<void> {
  const found = await queryThread(ctx, id, true)
  const targets = values.to === undefined ? await participants(ctx, found.threadId) : names(values.to)
  if (targets.length === 0) throw new CliError(`thread ${id} has no participant other than yourself`)
  await deliver(ctx, { targets, thread: found.threadId }, values, body)
}

/** `ID add NAME...`: each newcomer gets one no-reply note, so participants stay derived from messages. */
async function addNote(ctx: CliContext, threadId: string, newcomers: string[]): Promise<void> {
  await deliver(ctx, { targets: newcomers, thread: threadId }, { reply: false }, [`added by ${ctx.senderName}`])
}

/** Every participant but the caller, in order of first appearance (the order the board checks). */
async function participants(ctx: CliContext, id: string): Promise<string[]> {
  const found = await queryThread(ctx, id, true)
  const all = found.messages.flatMap((message) => [message.sender, ...message.recipients].map((who) => labelOf(who, ctx.session)))
  return [...new Set(all)].filter((name) => name.toLowerCase() !== ctx.senderName.toLowerCase())
}

async function view(ctx: CliContext, id: string, values: ViewOptions): Promise<void> {
  const title = values.title ?? values.name
  if (values.title !== undefined && values.name !== undefined) throw usageError("use only one of --title or --name")
  const actions = [title !== undefined, values.close, values.reopen].filter(Boolean).length
  if (actions > 1) throw usageError("use only one of --name, --close, or --reopen")
  if (actions > 0 && (values.headersOnly || values.full)) throw usageError("--headers-only and --full show a thread and cannot change it")
  if (values.headersOnly && values.full) throw usageError("use only one of --headers-only or --full")
  if (title !== undefined && !title.trim()) throw usageError("--name cannot be empty")
  if (actions === 0) {
    const result = await queryThread(ctx, id, values.headersOnly)
    const messages = result.messages.map((item) => shown(item, new Map(), ctx.session))
    // Default: earlier messages as one line each, the newest in full with receipts; --full shows every body.
    const full = values.headersOnly ? [] : values.full ? messages : messages.slice(-1)
    const receipts = values.headersOnly ? null : await receiptLines(ctx, full)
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

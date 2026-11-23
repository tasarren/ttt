import { randomUUID } from "node:crypto"

import { CHAT_KINDS } from "@ttt/board"
import type { ChatKind, DirectoryDataV1, RetainedResultV1 } from "@ttt/board"
import { Tmux } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { baseContext, closeContext, placeholder, query } from "../context.ts"
import { resolveSettings } from "../settings.ts"
import { dispatch } from "./messages.ts"

const USAGE = `usage: ttt join [SESSION] [--name NAME] [--replace] [--harness ${CHAT_KINDS.join("|")}]`
const OPTIONS = { name: { type: "string" }, replace: { type: "boolean", default: false }, harness: { type: "string" } } as const

/**
 * `ttt join [SESSION] [--name NAME] [--replace]`: binds this chat to a teammate (DEC-146). The session is the
 * argument, else the caller's tmux session; the teammate is `--name`, else one named from the chat. The pane
 * teammate is never taken implicitly. A plain shell with no chat ID gets a new `TTT_CHAT` to export.
 */
export async function join(argv: string[], binPath: string): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const { values, positionals } = parseCommandArgs(argv, OPTIONS)
  const [given, ...extra] = positionals
  if (extra.length > 0 || given?.includes(":") === true) throw usageError(USAGE)
  const settings = await resolveSettings()
  const tmux = new Tmux(settings.tmux)
  const ctx = baseContext(settings, tmux, binPath)
  try {
    const picked = pickChat(settings.chats, values.harness)
    const chat = picked ?? { harness: "shell" as const, chat: randomUUID() }
    // Without a name, a chat that already joined reports its binding instead of creating a second teammate.
    if (values.name === undefined && given === undefined && picked !== undefined) {
      const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
      const teammate = found.teammates.find((item) => item.id === found.bindings.find((b) => b.kind === chat.harness && b.descriptor === chat.chat)?.teammateId)
      const session = found.sessions.find((item) => item.id === teammate?.sessionId)
      if (teammate !== undefined && session !== undefined) {
        process.stdout.write(`already joined as ${session.name}:${teammate.name} (${teammate.id}) from ${chat.harness} chat ${chat.chat}\n`)
        return
      }
    }
    const session = given ?? (settings.tmux.enabled ? (await tmux.identity.detect(settings.currentPane).catch(() => null))?.session : undefined)
    if (session === undefined) throw new CliError(`ttt join needs a SESSION outside tmux; ${USAGE}`, 2)
    const teammate = values.name ?? defaultName(chat.harness, chat.chat)
    let data: Extract<RetainedResultV1, { op: "join" }>["data"]
    try {
      const { outcome, complete } = await dispatch(ctx, "join", { actor: placeholder(), session, teammate, ...chat, replace: values.replace })
      await complete()
      data = (outcome.result as Extract<RetainedResultV1, { op: "join" }>).data
    } catch(error) {
      if (error instanceof CliError && error.message === "IDENTITY_CONFLICT") {
        throw new CliError(`IDENTITY_CONFLICT: ${session}:${teammate} is joined by another chat, this chat joined another teammate, or the name is reserved; if the other chat is gone, rerun with --replace`, 1)
      }
      throw error
    }
    const line = `${data.changed ? "joined" : "already joined"} as ${data.actor.session}:${data.actor.teammate} (${data.actor.teammateId}) from ${chat.harness} chat ${chat.chat}`
    // A new shell chat prints `eval`-able output: the export, then the result as a shell comment.
    process.stdout.write(picked === undefined ? `export TTT_CHAT=${chat.chat}\n# ${line}\n` : `${line}\n`)
  } finally {
    closeContext(ctx)
  }
}

/** `harness-xxxxxx` from the chat ID's last six letters or digits; UUIDv7 heads repeat across chats. */
function defaultName(harness: ChatKind, chat: string): string {
  return `${harness}-${chat.replace(/[^A-Za-z0-9]/g, "").slice(-6).toLowerCase() || "chat"}`
}

/** `--harness` names the chat; without it the one chat ID present, or none for a new shell chat. */
function pickChat(chats: { harness: ChatKind; chat: string }[], harness: string | undefined): { harness: ChatKind; chat: string } | undefined {
  if (harness !== undefined) {
    if (!(CHAT_KINDS as readonly string[]).includes(harness)) throw usageError(`unknown harness ${harness}; ${USAGE}`)
    const found = chats.find((item) => item.harness === harness)
    if (found === undefined) throw new CliError(`no ${harness} chat ID in this environment; run ttt join inside that harness`, 2)
    return found
  }
  if (chats.length > 1) throw new CliError(`several chats are present (${chats.map((item) => item.harness).join(", ")}); pass --harness`, 2)
  return chats[0]
}

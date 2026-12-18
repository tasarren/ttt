import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { canonicalJson } from "@ttt/core"
import type { ChatKind, IdentityViewV1 } from "@ttt/core"
import { labelText } from "@ttt/tmux"
import type { Tmux } from "@ttt/tmux"

import { chatSeat, directoryOf, placeholder, query } from "../context.ts"
import type { Context } from "../context.ts"
import { routeOf } from "./join.ts"
import { dispatch } from "./messages.ts"

/** What a harness reports about one chat in this process: it opened (new, resumed, switched to), or it ended. */
export const ChatEvent = { Start: "start", End: "end" } as const
export type ChatEvent = (typeof ChatEvent)[keyof typeof ChatEvent]

/**
 * One chat lifecycle event, tmux-free at its core. Start rejoins the teammate this chat had when its binding ended
 * and nobody else holds it, with a fresh wake route, through the normal join; End ends the chat binding when
 * `endsBinding` (the harness chat is unreachable afterwards). Then the pane label consumer gets the result; it is
 * the only tmux call here. Returns the teammate now joined, or null.
 */
export async function chatSession(ctx: Context, tmux: Tmux, input: { event: ChatEvent; harness: ChatKind; chat: string; title: string | undefined; endsBinding: boolean }): Promise<IdentityViewV1 | null> {
  const { event, harness, chat } = input
  let teammate: IdentityViewV1 | null = null
  if (event === ChatEvent.Start) {
    teammate = await resumeChat(ctx, harness, chat)
  } else if (input.endsBinding) {
    const found = await directoryOf(ctx, null)
    const binding = chatSeat(found, harness, chat)
    const held = found.teammates.find((item) => item.id === binding?.teammateId)
    if (held !== undefined) await (await dispatch(ctx, "leave", { actor: { sessionId: held.sessionId, teammateId: held.id }, handoff: null, chat })).complete()
  }
  const title = input.title ?? (event === ChatEvent.Start ? await storedTitle(ctx, harness, chat) : undefined)
  ctx.bus.emit("cli.chat.shown", {
    ...(ctx.settings.currentPane === undefined ? {} : { paneId: ctx.settings.currentPane }),
    label: event === ChatEvent.End || teammate === null ? "" : labelText(harness, teammate.teammate, title),
  })
  return teammate
}

/** The chat's teammate: its active one, else the one it had, rejoined unless another chat holds it; null otherwise. */
export async function resumeChat(ctx: Context, harness: ChatKind, chat: string): Promise<IdentityViewV1 | null> {
  const last = await query<{ teammate: IdentityViewV1 | null; active: boolean }>(ctx, { op: "last-chat", input: { kind: harness, descriptor: chat } })
  return last.active ? last.teammate : last.teammate === null ? null : rejoin(ctx, harness, chat, last.teammate)
}

/** A plain join of the old name; a conflict (someone else holds it, name now reserved) leaves the chat unjoined. */
async function rejoin(ctx: Context, harness: ChatKind, chat: string, old: IdentityViewV1): Promise<IdentityViewV1 | null> {
  const route = await routeOf(ctx.settings, harness, chat)
  try {
    const { outcome, complete } = await dispatch(ctx, "join", { actor: placeholder(), session: old.session, teammate: old.teammate, harness, chat, replace: false,
      route: route === null ? null : canonicalJson(route), bootId: await readFile("/proc/sys/kernel/random/boot_id", "utf8").then((id) => id.trim(), () => null) })
    await complete()
    return (outcome.result as { data: { actor: IdentityViewV1 } }).data.actor
  } catch {
    return null
  }
}

/**
 * The chat's title where the harness stores it, read-only: Codex `state_5.sqlite`, agy `conversation_summaries.db`.
 * Claude passes `session_title` and OpenCode `--title`, so they need no lookup.
 */
async function storedTitle(ctx: Context, harness: ChatKind, chat: string): Promise<string | undefined> {
  const [file, sql] = harness === "codex" ? [join(ctx.settings.routeHomes.codexHome, "state_5.sqlite"), "select title from threads where id = ?"]
    : harness === "antigravity" ? [join(ctx.settings.routeHomes.antigravityHome, "conversation_summaries.db"), "select title from conversation_summaries where conversation_id = ?"]
      : [undefined, ""]
  if (file === undefined) return undefined
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const row = db.prepare(sql).get(chat) as { title?: unknown } | undefined
      return typeof row?.title === "string" ? row.title : undefined
    } finally { db.close() }
  } catch {
    // ponytail: a missing or newer schema shows no title; the label keeps teammate and harness.
    return undefined
  }
}

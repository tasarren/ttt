import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { NAME_RE } from "@ttt/board"

import { codexControl, codexSocket, opencodeFetch } from "./daemon/wake.ts"
import { wakePath } from "./settings.ts"
import type { Settings } from "./settings.ts"

const TIMEOUT_MS = 2000

/**
 * The join title `NAME-DDMMYY_HHMM` (local time), or `NAME-DDMMYY_HHMM-OLD` after an old title; undefined when the
 * old title already starts with `NAME-` (rejoin, resume), so it stays.
 */
export function chatTitle(name: string, old: string, now: Date): string | undefined {
  const kept = old.trim()
  if (kept.toLowerCase().startsWith(`${name.toLowerCase()}-`)) return undefined
  const two = (value: number): string => String(value).padStart(2, "0")
  const stamp = `${name}-${two(now.getDate())}${two(now.getMonth() + 1)}${two(now.getFullYear() % 100)}_${two(now.getHours())}${two(now.getMinutes())}`
  return kept === "" ? stamp : `${stamp}-${kept}`
}

/** The Claude marker a join leaves; the next UserPromptSubmit hook sets the title, as only a hook can. */
export function claudeTitleMarker(home: string, chat: string): string {
  return wakePath(home, `claude-${chat}.title`)
}

/**
 * Names the joined chat after its teammate with `chatTitle` and returns the chat's title (new or kept). Every harness is best effort and silent: a failure,
 * a missing service or an unknown answer leaves the title as it is, and join never fails here.
 */
export async function titleChat(settings: Settings, harness: string, chat: string, route: Record<string, string> | null, name: string, now = new Date()): Promise<string | undefined> {
  try {
    switch (harness) {
      case "opencode": return route?.["registration"] === undefined ? undefined : await opencode(route["registration"], chat, name, now)
      case "codex": return await codex(settings.routeHomes.codexHome, chat, name, now)
      case "antigravity": return await antigravity(settings, chat, name, now)
      case "claude":
        if (!NAME_RE.test(chat)) return undefined
        await mkdir(wakePath(settings.home), { recursive: true })
        await writeFile(claudeTitleMarker(settings.home, chat), `${JSON.stringify({ name, at: now.toISOString() })}\n`)
        return undefined
      default: return undefined
    }
  } catch {
    // ponytail: no retry; the next join with a new name tries again.
    return undefined
  }
}

/** GET the session title, then POST `/rename` (OpenCode 2.4.2), PATCH when that route is missing. */
async function opencode(registration: string, chat: string, name: string, now: Date): Promise<string | undefined> {
  const path = `/api/session/${encodeURIComponent(chat)}`
  const call = (method: string, at: string, body: object | null): Promise<Response> => opencodeFetch(registration, at, method, body, AbortSignal.timeout(TIMEOUT_MS))
  const found = await call("GET", path, null)
  if (!found.ok) { await found.body?.cancel(); return undefined }
  const answer = await found.json() as { data?: { title?: unknown }; title?: unknown }
  const raw = answer.data?.title ?? answer.title
  const old = typeof raw === "string" ? raw : ""
  const title = chatTitle(name, old, now)
  if (title === undefined) return old
  const renamed = await call("POST", `${path}/rename`, { title })
  await renamed.body?.cancel()
  if (renamed.status === 404) await (await call("PATCH", path, { title })).body?.cancel()
  return title
}

/** `thread/read` then `thread/name/set` over the shared app-server's control socket; no daemon, no title. */
async function codex(codexHome: string, chat: string, name: string, now: Date): Promise<string | undefined> {
  const socket = codexSocket(codexHome)
  return codexControl(socket, AbortSignal.timeout(TIMEOUT_MS), async(call) => {
    const read = await call("thread/read", { threadId: chat, includeTurns: false }) as { thread?: { name?: unknown } } | undefined
    const old = typeof read?.thread?.name === "string" ? read.thread.name : ""
    const title = chatTitle(name, old, now)
    if (title === undefined) return old
    await call("thread/name/set", { threadId: chat, name: title })
    return title
  })
}

/**
 * The old title from agy's read-only `conversation_summaries.db`, then `UpdateConversationAnnotations` on the chat's
 * language server, whose address and CSRF token only the agent's tool shell has.
 * ponytail: undocumented agy 1.5.20 RPC; a changed service answers non-OK and the title stays.
 */
async function antigravity(settings: Settings, chat: string, name: string, now: Date): Promise<string | undefined> {
  const server = settings.antigravityServer
  if (server === null) return undefined
  let old = ""
  try {
    const db = new DatabaseSync(join(settings.routeHomes.antigravityHome, "conversation_summaries.db"), { readOnly: true })
    try {
      const row = db.prepare("select title from conversation_summaries where conversation_id = ?").get(chat) as { title?: unknown } | undefined
      if (typeof row?.title === "string") old = row.title
    } finally { db.close() }
  } catch {
    // No summary yet: the chat has no title to keep.
  }
  const title = chatTitle(name, old, now)
  if (title === undefined) return old
  const response = await fetch(`http://${server.address}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`, {
    method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": server.token },
    body: JSON.stringify({ cascadeId: chat, annotations: { title }, mergeAnnotations: true }),
  })
  await response.body?.cancel()
  return response.ok ? title : old
}

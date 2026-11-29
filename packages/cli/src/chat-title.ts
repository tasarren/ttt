import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { codexControl, opencodeFetch } from "./daemon/wake.ts"
import type { Settings } from "./settings.ts"

/** A chat ID that names a file in the wake folder. */
const SAFE_FILE = /^[A-Za-z0-9_-]+$/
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
  return join(home, "wake", `claude-${chat}.title`)
}

/**
 * Names the joined chat after its teammate with `chatTitle`. Every harness is best effort and silent: a failure,
 * a missing service or an unknown answer leaves the title as it is, and join never fails here.
 */
export async function titleChat(settings: Settings, harness: string, chat: string, route: Record<string, string> | null, name: string, now = new Date()): Promise<void> {
  try {
    switch (harness) {
      case "opencode": if (route?.["registration"] !== undefined) await opencode(route["registration"], chat, name, now); return
      case "codex": await codex(settings.routeHomes.codexHome, chat, name, now); return
      case "antigravity": await antigravity(settings, chat, name, now); return
      case "claude":
        if (!SAFE_FILE.test(chat)) return
        await mkdir(join(settings.home, "wake"), { recursive: true })
        await writeFile(claudeTitleMarker(settings.home, chat), `${JSON.stringify({ name, at: now.toISOString() })}\n`)
        return
      default: return
    }
  } catch {
    // ponytail: no retry; the next join with a new name tries again.
  }
}

/** GET the session title, then POST `/rename` (OpenCode 2.4.2), PATCH when that route is missing. */
async function opencode(registration: string, chat: string, name: string, now: Date): Promise<void> {
  const path = `/api/session/${encodeURIComponent(chat)}`
  const call = (method: string, at: string, body: object | null): Promise<Response> => opencodeFetch(registration, at, method, body, AbortSignal.timeout(TIMEOUT_MS))
  const found = await call("GET", path, null)
  if (!found.ok) { await found.body?.cancel(); return }
  const answer = await found.json() as { data?: { title?: unknown }; title?: unknown }
  const raw = answer.data?.title ?? answer.title
  const title = chatTitle(name, typeof raw === "string" ? raw : "", now)
  if (title === undefined) return
  const renamed = await call("POST", `${path}/rename`, { title })
  await renamed.body?.cancel()
  if (renamed.status === 404) await (await call("PATCH", path, { title })).body?.cancel()
}

/** `thread/read` then `thread/name/set` over the shared app-server's control socket; no daemon, no title. */
async function codex(codexHome: string, chat: string, name: string, now: Date): Promise<void> {
  const socket = join(codexHome, "app-server-control", "app-server-control.sock")
  await codexControl(socket, AbortSignal.timeout(TIMEOUT_MS), async(call) => {
    const read = await call("thread/read", { threadId: chat, includeTurns: false }) as { thread?: { name?: unknown } } | undefined
    const title = chatTitle(name, typeof read?.thread?.name === "string" ? read.thread.name : "", now)
    if (title !== undefined) await call("thread/name/set", { threadId: chat, name: title })
  })
}

/**
 * The old title from agy's read-only `conversation_summaries.db`, then `UpdateConversationAnnotations` on the chat's
 * language server, whose address and CSRF token only the agent's tool shell has.
 * ponytail: undocumented agy 1.5.20 RPC; a changed service answers non-OK and the title stays.
 */
async function antigravity(settings: Settings, chat: string, name: string, now: Date): Promise<void> {
  const server = settings.antigravityServer
  if (server === null) return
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
  if (title === undefined) return
  const response = await fetch(`http://${server.address}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`, {
    method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": server.token },
    body: JSON.stringify({ cascadeId: chat, annotations: { title }, mergeAnnotations: true }),
  })
  await response.body?.cancel()
}

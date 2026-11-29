import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readdir, readFile, rm } from "node:fs/promises"
import { join as joinPath } from "node:path"

import { CHAT_KINDS, assertNewName, canonicalJson } from "@ttt/board"
import type { ChatKind, DirectoryDataV1, RetainedResultV1 } from "@ttt/board"
import { Tmux } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { saveAntigravityRoute } from "../antigravity-route.ts"
import { CliError, usageError } from "../cli-error.ts"
import { baseContext, closeContext, placeholder, query, seatClaim } from "../context.ts"
import { pickSession } from "../session-name.ts"
import { resolveSettings } from "../settings.ts"
import type { Settings } from "../settings.ts"
import { dispatch } from "./messages.ts"

const USAGE = `usage: ttt join [SESSION] [--name NAME] [--replace] [--harness ${CHAT_KINDS.join("|")}]`
const SAFE_FILE = /^[A-Za-z0-9_-]+$/
const OPTIONS = { name: { type: "string" }, replace: { type: "boolean", default: false }, harness: { type: "string" } } as const

/**
 * `ttt join [SESSION] [--name NAME] [--replace]`: binds this chat to a teammate (DEC-146) in the `pickSession`
 * session. The teammate is `--name`, else one named from the chat. The pane
 * teammate is never taken implicitly; `--replace` inside a pane of the session moves that pane to the teammate and
 * restamps it. A plain shell with no chat ID gets a new `TTT_CHAT` to export.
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
    const found = picked === undefined ? undefined : await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    const current = found?.teammates.find((item) => item.id === found.bindings.find((b) => b.kind === chat.harness && b.descriptor === chat.chat)?.teammateId)
    const joined = found?.sessions.find((item) => item.id === current?.sessionId)
    // Without a name, a chat that already joined reports its binding instead of creating a second teammate.
    if (values.name === undefined && given === undefined && current !== undefined && joined !== undefined) {
      process.stdout.write(`already joined as ${joined.name}:${current.name}\n`)
      return
    }
    // TMUX_PANE only, never process ancestry: a harness service parents every agent command from its own pane.
    const here = settings.tmux.enabled ? await tmux.identity.detect(settings.currentPane).catch(() => null) : null
    const session = await pickSession(given, here ?? undefined, joined?.name)
    const teammate = values.name ?? defaultName(chat.harness, chat.chat)
    try { assertNewName(session, "session name"); assertNewName(teammate, "teammate name") } catch(error) { throw usageError(error instanceof Error ? error.message : String(error)) }
    // A pane of that session binds its tmux session (A1); `--replace` also moves this pane to the teammate.
    const inSession = here !== null && here.session.toLowerCase() === session.toLowerCase()
    const pane = values.replace && inSession ? here.paneId : null
    const registration = inSession ? { actor: await seatClaim(tmux, here.paneId, session, teammate), targets: [] } : undefined
    const route = await routeOf(settings, chat.harness, chat.chat)
    // A replace deactivates this chat's binding and the teammate's chat; their Claude wake files go with them.
    const replaced = values.replace ? await claudeChats(ctx, session, teammate, chat) : []
    let data: Extract<RetainedResultV1, { op: "join" }>["data"]
    try {
      const { outcome, complete } = await dispatch(ctx, "join", { actor: placeholder(), session, teammate, ...chat, replace: values.replace,
        route: route === null ? null : canonicalJson(route), bootId: await readFile("/proc/sys/kernel/random/boot_id", "utf8").then((id) => id.trim(), () => null) }, registration)
      await complete()
      data = (outcome.result as Extract<RetainedResultV1, { op: "join" }>).data
      if (pane !== null) await tmux.panes.stamp(pane, await tmux.inventory.listAllPanes(), { agent: data.actor.teammate })
    } catch(error) {
      if (error instanceof CliError && error.message === "IDENTITY_CONFLICT") {
        const held = await holderKind(ctx, session, teammate)
        throw new CliError(held === undefined
          ? `IDENTITY_CONFLICT: this chat joined another teammate, or ${session}:${teammate} is reserved; rerun with --replace to move this chat`
          : `${session}:${teammate} is held by ${/^[aeiou]/.test(held) ? "an" : "a"} ${held} chat; if closed: ttt join ${session} --name ${teammate} --replace`, 1)
      }
      throw error
    }
    for (const id of data.changed ? replaced : []) {
      for (const file of [id, `${id}.fired`]) await rm(joinPath(settings.home, "wake", file), { force: true })
    }
    const line = `${data.changed ? "joined" : "already joined"} as ${data.actor.session}:${data.actor.teammate}`
    // A new shell chat prints `eval`-able output: the export, then the result as a shell comment.
    process.stdout.write(picked === undefined ? `export TTT_CHAT=${chat.chat}\n# ${line}\n` : `${line}\n`)
    if (data.handoff !== null) process.stdout.write(`${picked === undefined ? "# " : ""}handoff: ${data.handoff}${existsSync(data.handoff) ? "" : " (missing)"}\n`)
    if (chat.harness === "opencode" && route === null) process.stdout.write("no OpenCode service registration serves this chat; it gets no native wake\n")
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

/**
 * The chat's wake route address (REQ-37), never a secret. OpenCode: the service registration that serves the
 * session, probed with `GET /api/session/<id>`; none (`--standalone`, `--server`) stores null.
 */
async function routeOf(settings: Settings, harness: ChatKind, chat: string): Promise<Record<string, string> | null> {
  if (harness === "codex") return { codexHome: settings.routeHomes.codexHome, cwd: process.cwd() }
  // The chat ID names a file; refuse anything that could leave the wake folder.
  if (harness === "claude") return SAFE_FILE.test(chat) ? { trigger: joinPath(settings.home, "wake", chat) } : null
  if (harness === "antigravity") return saveAntigravityRoute(settings)
  if (harness !== "opencode") return null
  const folder = settings.routeHomes.opencodeState
  const names = await readdir(folder).catch(() => [])
  for (const name of names.filter((item) => /^service(-[^/]+)?\.json$/.test(item)).sort()) {
    const registration = joinPath(folder, name)
    try {
      const { url, password } = JSON.parse(await readFile(registration, "utf8")) as { url?: unknown; password?: unknown }
      if (typeof url !== "string") continue
      const headers = typeof password === "string" ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : {}
      const found = await fetch(`${url.replace(/\/$/, "")}/api/session/${encodeURIComponent(chat)}`, { headers, signal: AbortSignal.timeout(2000) })
      if (found.ok) return { registration }
    } catch {
      // ponytail: an unreadable registration or a dead service is skipped; join never fails on discovery.
    }
  }
  return null
}

/** The chat kind holding `session:teammate`, for the one-line conflict hint; undefined when no chat holds it. */
async function holderKind(ctx: ReturnType<typeof baseContext>, session: string, teammate: string): Promise<string | undefined> {
  const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session } }).catch(() => undefined)
  const target = found?.teammates.find((item) => item.key === teammate.toLowerCase())?.id
  return found?.bindings.find((b) => b.teammateId === target && b.kind !== "tmux")?.kind
}

/**
 * Claude chat IDs whose binding a `--replace` join of `session:teammate` deactivates. The joining chat keeps
 * its trigger path when it moves, so its own files stay.
 */
async function claudeChats(ctx: ReturnType<typeof baseContext>, session: string, teammate: string, chat: { harness: ChatKind; chat: string }): Promise<string[]> {
  const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session } })
  const target = found.teammates.find((item) => item.key === teammate.toLowerCase())?.id
  return found.bindings.filter((b) => b.kind === "claude" && SAFE_FILE.test(b.descriptor) && b.teammateId === target && !(chat.harness === "claude" && b.descriptor === chat.chat))
    .map((b) => b.descriptor)
}

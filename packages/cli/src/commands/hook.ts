import { NATIVE_HARNESSES } from "@ttt/board"
import type { DirectoryDataV1, NoticesData } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { chatTitle, claudeTitleMarker } from "../chat-title.ts"
import { baseContext, boundTeammate, closeContext, query, seatContext } from "../context.ts"
import { daemonHome, resolveSettings } from "../settings.ts"
import { wakeWarnings } from "./inbox.ts"
import { dispatch } from "./messages.ts"

/** Whole-run budget including autostart (FND-127); the installed hook timeout is 20 s. */
const HOOK_DEADLINE_MS = 15_000
/** SessionEnd runs while Claude closes; its installed timeout is 3 s. */
const END_DEADLINE_MS = 2500
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50
/** Names are ASCII, so characters are bytes; this keeps the first line far below NOTICE_BYTES. */
const LABEL_CHARS = 200
/** A chat ID that names a file in the wake folder; the same rule `ttt join` applies to the trigger path. */
const SAFE_FILE = /^[A-Za-z0-9_-]+$/

/**
 * `ttt hook claude|codex|opencode|antigravity [SESSION_ID]`: one receipt-neutral notice of the caller's eligible unread mail
 * for a harness prompt hook (REQ-28). Claude, Codex and Antigravity pass hook JSON on stdin; the OpenCode plugin passes the
 * chat ID. The chat ID decides (DEC-144); an unjoined chat gets one join reminder on every prompt (DEC-146).
 * Without a chat ID the registered pane decides. The prompt notice also shows the caller's wake warnings (REQ-39)
 * and marks them shown. Never registers, never changes receipt states, and always exits 0: a failure is one stderr
 * line, so the prompt always continues.
 * Claude wake hooks (REQ-41): `claude --watch` (SessionStart) names the chat's trigger in `watchPaths`;
 * `claude --wake` (FileChanged, asyncRewake) for its own trigger with mail writes `<trigger>.fired`, prints the
 * notice to stderr and exits 2, which wakes the idle chat. Anything else exits 0 with no output.
 */
export async function hook(argv: string[], binPath: string): Promise<void> {
  // ponytail: a hung daemon call is cut by exiting; an in-flight query has no effect on the store.
  const deadline = argv[1] === "--end" ? END_DEADLINE_MS : HOOK_DEADLINE_MS
  setTimeout(() => {
    process.stderr.write(`ttt hook: no answer within ${deadline} ms\n`)
    process.exit(0)
  }, deadline).unref()
  process.exitCode = 0
  try {
    const [harness, ...rest] = argv
    if (!(NATIVE_HARNESSES as readonly (string | undefined)[]).includes(harness)) throw new Error(`usage: ttt hook ${NATIVE_HARNESSES.join("|")} [--watch|--wake|--end]`)
    const mode = harness === "claude" ? rest[0] : undefined
    const input = harness === "opencode" ? { chat: rest[0]?.trim() ?? "" } : hookInput(process.stdin.isTTY ? "" : await text(process.stdin))
    const { chat } = input
    const trigger = SAFE_FILE.test(chat) ? join(daemonHome(), "wake", chat) : ""
    if (mode === "--watch") {
      if (trigger === "") return
      // A watcher on a missing folder may never see the trigger appear.
      await mkdir(join(daemonHome(), "wake"), { recursive: true })
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: [trigger] } })}\n`)
      return
    }
    if (mode === "--end") { await endChat(chat, binPath); return }
    if (mode === "--wake") {
      // The trigger's removal (a replaced join) also changes the file; only a write wakes.
      if (trigger === "" || input.file !== trigger || input.event === "unlink") return
      const found = await notice(String(harness), chat, binPath, false)
      if (found === "") return
      await writeFile(`${trigger}.fired`, `${new Date().toISOString()}\n`)
      process.stderr.write(found)
      process.exitCode = 2
      return
    }
    if (harness === "antigravity") {
      // Antigravity reads JSON, so silence is `{}`.
      process.stdout.write(`${JSON.stringify(SAFE_FILE.test(chat) ? await antigravity(input, chat, binPath) : {})}\n`)
      return
    }
    const found = await notice(String(harness), chat, binPath, true)
    const title = harness === "claude" && SAFE_FILE.test(chat) ? await claudeTitle(chat, input.sessionTitle) : undefined
    // A title needs hook JSON; the notice then rides along as `additionalContext`, the same text plain stdout adds.
    if (title !== undefined) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", sessionTitle: title, ...found === "" ? {} : { additionalContext: found } } })}\n`)
    else if (found !== "") process.stdout.write(found)
  } catch(error) {
    process.stderr.write(`ttt hook: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

/** The caller's notice, or with `remind` the join reminder for an unjoined chat; "" when there is nothing to say. */
async function notice(harness: string, chat: string, binPath: string, remind: boolean): Promise<string> {
  const settings = await resolveSettings()
  const reminder = remind ? `ttt: this ${harness} chat has not joined a teammate. Run: ttt join --name NAME\n` : ""
  // A home without a store holds no caller; never start the daemon just to learn that.
  if (!existsSync(join(settings.home, "ttt.sqlite"))) return chat === "" ? "" : reminder
  const tmux = new Tmux(settings.tmux)
  // A chat ID decides with no tmux call (DEC-144); only a hook without one looks at the pane.
  const seat = chat === "" && settings.tmux.enabled ? await tmux.identity.detect(settings.currentPane).catch(() => null) : null
  if (seat === null && chat === "") return ""
  const ctx = baseContext(settings, tmux, binPath)
  try {
    const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    const held = seat === null ? undefined : boundTeammate((await seatContext(settings, tmux, binPath, seat, seat.windowName)).claim!, found)
    const binding = seat === null
      ? found.bindings.find((item) => item.kind === harness && item.descriptor === chat)
      : found.bindings.find((item) => item.teammateId === held?.id && item.kind === "tmux")
    if (binding === undefined) return seat === null ? reminder : ""
    const { bindings: [result] } = await query<NoticesData>(ctx, { op: "notices", input: { bindings: [binding.id], max: NOTICE_THREADS } })
    const mail = result?.state === "active" && result.eligible > 0 ? render(result) : ""
    // Only the prompt notice shows the sender's warnings; a Claude wake fires for mail, not for them.
    const sessionId = found.teammates.find((item) => item.id === binding.teammateId)?.sessionId
    // The board checks the binding is still active and marks only the lines that fit beside the mail.
    return remind && sessionId !== undefined
      ? mail + await wakeWarnings(ctx, { sessionId, teammateId: binding.teammateId }, binding.id, NOTICE_BYTES - Buffer.byteLength(mail))
      : mail
  } finally {
    closeContext(ctx)
  }
}

/**
 * Antigravity PreInvocation (before every model call) and Stop (turn end). Injected steps stay in the chat, so a
 * notice goes out only when its text differs from the last one sent to this chat (`antigravity-CHAT.last`, a
 * hash). PreInvocation injects a system message and clears the idle marker; Stop continues the turn once with the
 * notice, else marks the chat idle (`antigravity-CHAT.idle`) for the daemon's wake. A subagent call (empty
 * `lastUserInput`) gets no join reminder.
 * ponytail: the text names counts and first IDs per thread, not every unread ID, so a read and an arrival in
 * one thread that keep both can stay silent until the next change.
 */
async function antigravity(input: ReturnType<typeof hookInput>, chat: string, binPath: string): Promise<object> {
  const folder = join(daemonHome(), "wake")
  const stop = input.hookEventName === "Stop"
  const idle = join(folder, `antigravity-${chat}.idle`)
  if (!stop) await rm(idle, { force: true })
  const found = await notice("antigravity", chat, binPath, !stop && input.lastUserInput !== "")
  const last = join(folder, `antigravity-${chat}.last`)
  const hash = createHash("sha256").update(found).digest("hex")
  const fresh = found !== "" && await readFile(last, "utf8").catch(() => "") !== hash
  if (fresh || stop) await mkdir(folder, { recursive: true })
  if (fresh) await writeFile(last, hash)
  if (stop) {
    if (fresh) return { decision: "continue", reason: found.trimEnd() }
    await writeFile(idle, `${new Date().toISOString()}\n`)
    return {}
  }
  return fresh ? { injectSteps: [{ systemMessage: { systemMessage: found.trimEnd() } }] } : {}
}

/** `claude --end` (SessionEnd): only this chat's binding ends. The pane binding and any handoff stay. */
async function endChat(chat: string, binPath: string): Promise<void> {
  const settings = await resolveSettings()
  if (chat === "" || !existsSync(join(settings.home, "ttt.sqlite"))) return
  const ctx = baseContext(settings, new Tmux(settings.tmux), binPath)
  try {
    const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    const binding = found.bindings.find((item) => item.kind === "claude" && item.descriptor === chat)
    const teammate = found.teammates.find((item) => item.id === binding?.teammateId)
    if (teammate === undefined) return
    const { complete } = await dispatch(ctx, "leave", { actor: { sessionId: teammate.sessionId, teammateId: teammate.id }, handoff: null, chat })
    await complete()
  } finally {
    closeContext(ctx)
  }
}

/**
 * The chat ID and, for FileChanged, the changed file from Claude, Codex or Antigravity hook JSON (Antigravity names
 * the chat `conversationId`, the event `hookEventName`, and leaves `lastUserInput` empty for a subagent);
 * malformed input names no chat.
 */
function hookInput(input: string): { chat: string; file?: unknown; event?: unknown; hookEventName?: unknown; lastUserInput?: unknown; sessionTitle?: unknown } {
  try {
    const value = JSON.parse(input) as Record<string, unknown> | null
    const id = value?.["session_id"] ?? value?.["sessionID"] ?? value?.["conversationId"]
    return { chat: typeof id === "string" ? id.trim() : "", file: value?.["file_path"], event: value?.["event"],
      hookEventName: value?.["hookEventName"], lastUserInput: value?.["lastUserInput"] ?? "", sessionTitle: value?.["session_title"] }
  } catch {
    return { chat: "" }
  }
}

/**
 * The title a join left for this Claude chat (`claude-CHAT.title`), built once with the hook's `session_title` as
 * the old title; the marker goes either way. Undefined without a marker or when the title already names the teammate.
 */
async function claudeTitle(chat: string, old: unknown): Promise<string | undefined> {
  const marker = claudeTitleMarker(daemonHome(), chat)
  const raw = await readFile(marker, "utf8").catch(() => undefined)
  if (raw === undefined) return undefined
  await rm(marker, { force: true })
  const { name, at } = JSON.parse(raw) as { name?: unknown; at?: unknown }
  if (typeof name !== "string" || typeof at !== "string") return undefined
  return chatTitle(name, typeof old === "string" ? old : "", new Date(at))
}

/** Plain text, at most NOTICE_BYTES (the header is bounded, thread lines stop 100 bytes short for the footer): who, how many, which threads, and the read command. */
function render(notice: Extract<NoticesData["bindings"][number], { state: "active" }>): string {
  const { actor, eligible, threads, remainingThreads } = notice
  // Names have no length limit; a long label is shortened so the count and the read command always fit.
  const label = `${actor.session}:${actor.teammate}`
  let out = `ttt: ${eligible} unread for ${label.length > LABEL_CHARS ? `${label.slice(0, LABEL_CHARS - 3)}...` : label}. Run: ttt read\n`
  let shown = 0
  for (const thread of threads) {
    const line = `- thread ${thread.threadId}: ${thread.unread} unread, first ${thread.firstMessageId}\n`
    if (Buffer.byteLength(out + line) > NOTICE_BYTES - 100) break
    out += line
    shown += 1
  }
  const more = threads.length - shown + remainingThreads
  return more > 0 ? `${out}- ${more} more threads with unread mail remain\n` : out
}

import { CHAT_KINDS, NAME_RE, NATIVE_HARNESSES } from "@ttt/board"
import type { ChatKind, MessageViewV1, NoticesData } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { chatTitle, claudeTitleMarker } from "../chat-title.ts"
import { boundTeammate, chatSeat, directoryOf, query, seatContext, withBase } from "../context.ts"
import type { Context } from "../context.ts"
import { wakeText } from "../daemon/delivery.ts"
import { loadClientSettings } from "../daemon/start.ts"
import { callerEnv, daemonHome, outsideMarker, wakePath } from "../settings.ts"
import { ChatEvent, chatSession, resumeChat } from "./chat-session.ts"
import { wakeWarnings } from "./inbox.ts"
import { dispatch } from "./messages.ts"
import { errorMessage } from "../cli-error.ts"

/** Whole-run budget including autostart (FND-127); the installed hook timeout is 20 s. */
const HOOK_DEADLINE_MS = 15_000
/** SessionEnd runs while Claude closes; its installed timeout is 3 s. */
const END_DEADLINE_MS = 2500
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50
/** Names are ASCII, so characters are bytes; this keeps the first line far below NOTICE_BYTES. */
const LABEL_CHARS = 200

/**
 * `ttt hook claude|codex|opencode|antigravity [SESSION_ID]`: one receipt-neutral notice of the caller's eligible unread mail
 * for a harness prompt hook (REQ-28). Claude, Codex and Antigravity pass hook JSON on stdin; the OpenCode plugin passes the
 * chat ID. The chat ID decides (DEC-144); an unjoined chat gets nothing: a chat outside ttt sees no ttt text.
 * Without a chat ID the registered pane decides. The prompt notice also shows the caller's wake warnings (REQ-39)
 * and marks them shown. Never registers, never changes receipt states, and always exits 0: a failure is one stderr
 * line, so the prompt always continues.
 * Mid-turn hooks (the OpenCode context hook, Antigravity PreInvocation) show mail only while urgent mail is unread;
 * normal mail waits for the turn-end wake. Claude wake hooks (REQ-41): `claude --watch` (SessionStart) names the
 * chat's trigger in `watchPaths`; `claude --wake` (FileChanged, asyncRewake) for its own trigger reads the chat's
 * unread mail (receipts become read), writes `<trigger>.fired`, prints the mail to stderr and exits 2, which wakes
 * the idle chat with the mail in its transcript. Anything else exits 0 with no output.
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
    if (!(NATIVE_HARNESSES as readonly (string | undefined)[]).includes(harness)) throw new Error(`usage: ttt hook ${NATIVE_HARNESSES.join("|")} [--watch|--wake|--start|--end]`)
    const mode = rest[0]?.startsWith("--") === true ? rest[0] : undefined
    // OpenCode passes `[--start|--end] CHAT [TITLE]` as arguments; the others pass hook JSON on stdin.
    const args = mode === undefined ? rest : rest.slice(1)
    const input = harness === "opencode" ? { chat: args[0]?.trim() ?? "", sessionTitle: args[1] } : hookInput(process.stdin.isTTY ? "" : await text(process.stdin))
    const { chat } = input
    const trigger = NAME_RE.test(chat) ? wakePath(daemonHome(), chat) : ""
    if (mode === "--watch") {
      if (trigger === "") return
      // A watcher on a missing folder may never see the trigger appear.
      await mkdir(wakePath(daemonHome()), { recursive: true })
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: [trigger] } })}\n`)
      await chatEvent(String(harness), chat, ChatEvent.Start, input.sessionTitle, binPath)
      return
    }
    if (mode === "--start") {
      await chatEvent(String(harness), chat, ChatEvent.Start, input.sessionTitle, binPath)
      return
    }
    if (mode === "--end") { await chatEvent(String(harness), chat, ChatEvent.End, undefined, binPath); return }
    if (mode === "--wake") {
      // The trigger's removal (a replaced join) also changes the file; only a write wakes.
      if (trigger === "" || input.file !== trigger || input.event === "unlink") return
      const found = await wakeRead(chat, binPath)
      if (found === "") return
      await writeFile(`${trigger}.fired`, `${new Date().toISOString()}\n`)
      process.stderr.write(found)
      process.exitCode = 2
      return
    }
    if (harness === "antigravity") {
      // Antigravity reads JSON, so silence is `{}`.
      process.stdout.write(`${JSON.stringify(NAME_RE.test(chat) ? await antigravity(input, chat, binPath) : {})}\n`)
      return
    }
    const found = await notice(String(harness), chat, binPath, true, true, harness === "opencode" ? Show.Urgent : Show.All)
    const title = harness === "claude" && NAME_RE.test(chat) ? await claudeTitle(chat, input.sessionTitle) : undefined
    // A title needs hook JSON; the notice then rides along as `additionalContext`, the same text plain stdout adds.
    if (title !== undefined) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", sessionTitle: title, ...found === "" ? {} : { additionalContext: found } } })}\n`)
    else if (found !== "") process.stdout.write(found)
  } catch(error) {
    process.stderr.write(`ttt hook: ${errorMessage(error)}\n`)
  }
}

/** Which unread mail makes a notice: any, only urgent (mid-turn), or urgent/reply-needed (turn end; never FYI alone). */
const Show = { All: "all", Urgent: "urgent", Waking: "waking" } as const
type Show = (typeof Show)[keyof typeof Show]

/**
 * The caller's notice; "" when there is nothing to say, including for a chat or pane outside ttt. With `prompt`, the
 * notice also carries the caller's sender warnings. With `rejoin`, an unbound chat gets one `last-chat` lookup: an
 * `offline` teammate rejoins silently (no tmux call), anything else leaves the outside marker, so every later hook
 * of that chat returns at the `existsSync` check with no daemon call. `ttt join` and a chat start remove the marker.
 */
async function notice(harness: string, chat: string, binPath: string, prompt: boolean, rejoin: boolean, show: Show): Promise<string> {
  const env = callerEnv()
  // A home without a store holds no caller; never start the daemon just to learn that.
  if (!existsSync(join(env.home, "ttt.sqlite"))) return ""
  if (chat === "" && env.currentPane === undefined) return ""
  const outside = NAME_RE.test(chat) ? outsideMarker(env.home, harness, chat) : ""
  if (outside !== "" && existsSync(outside)) return ""
  const client = await loadClientSettings(env, binPath)
  const { settings } = client
  const tmux = new Tmux(settings.tmux)
  // A chat ID decides with no tmux call (DEC-144); only a hook without one looks at the pane.
  const seat = chat === "" && settings.tmux.enabled ? await tmux.identity.detect(settings.currentPane).catch(() => null) : null
  if (seat === null && chat === "") return ""
  return withBase(client, tmux, binPath, async(ctx) => {
    let found = await directoryOf(ctx, null)
    const held = seat === null ? undefined : boundTeammate((await seatContext(client, tmux, binPath, seat, seat.windowName)).claim!, found)
    let binding = seat === null
      ? chatSeat(found, harness, chat)
      : found.bindings.find((item) => item.teammateId === held?.id && item.kind === "tmux")
    if (binding === undefined && rejoin && outside !== "" && (CHAT_KINDS as readonly string[]).includes(harness)) {
      if (await resumeChat(ctx, harness as ChatKind, chat) === null) {
        await mkdir(wakePath(env.home), { recursive: true })
        await writeFile(outside, "")
        return ""
      }
      found = await directoryOf(ctx, null)
      binding = chatSeat(found, harness, chat)
    }
    if (binding === undefined) return ""
    const { bindings: [result] } = await query<NoticesData>(ctx, { op: "notices", input: { bindings: [binding.id], max: NOTICE_THREADS } })
    const active = result?.state === "active" ? result : undefined
    // OpenCode's plugin keeps the first line in the system prompt on every request: it must never change while
    // joined, so it names the teammate and no counts. It also survives a context compression.
    const joined = harness === "opencode" && active !== undefined ? `ttt: joined as ${noticeLabel(active.actor)}\n` : ""
    const due = active === undefined ? 0 : show === Show.Urgent ? active.urgent : show === Show.Waking ? active.waking : active.eligible
    const mail = joined + (active !== undefined && due > 0 ? render(active) : "")
    // Only the prompt notice shows the sender's warnings; a Claude wake fires for mail, not for them.
    const sessionId = found.teammates.find((item) => item.id === binding.teammateId)?.sessionId
    // The board checks the binding is still active and marks only the lines that fit beside the mail.
    return prompt && sessionId !== undefined
      ? mail + await wakeWarnings(ctx, { sessionId, teammateId: binding.teammateId }, binding.id, NOTICE_BYTES - Buffer.byteLength(mail))
      : mail
  })
}

/**
 * Claude `--wake`: consumes the chat's unread mail through the normal `read` operation and returns it formatted like
 * the daemon's chat wakes (asyncRewake stores stderr in the transcript, so the agent needs no `ttt read`). "" when
 * the chat is outside ttt or nothing is unread. ponytail: one read of at most 1,000 messages or the result frame;
 * the rest stays unread and the footer says so.
 */
async function wakeRead(chat: string, binPath: string): Promise<string> {
  const env = callerEnv()
  if (!existsSync(join(env.home, "ttt.sqlite")) || existsSync(outsideMarker(env.home, "claude", chat))) return ""
  const client = await loadClientSettings(env, binPath)
  return withBase(client, new Tmux(client.settings.tmux), binPath, async(base) => {
    const found = await directoryOf(base, null)
    const binding = chatSeat(found, "claude", chat)
    const teammate = found.teammates.find((item) => item.id === binding?.teammateId)
    const session = found.sessions.find((item) => item.id === teammate?.sessionId)
    if (teammate === undefined || session === undefined) return ""
    const ctx: Context = { ...base, session: session.name, senderName: teammate.name, windowName: teammate.name, senderPane: "", via: "native",
      actor: { sessionId: session.id, teammateId: teammate.id } }
    const executed = await dispatch(ctx, "read", { actor: ctx.actor, max: 1000, latest: false, only: null, audit: null })
    const data = (executed.outcome.result as { data: { items: { message: MessageViewV1 }[]; remaining: number } }).data
    await executed.complete()
    return data.items.length === 0 ? "" : `${wakeText(data.items.map((item) => item.message), data.remaining, session.name, executed.bodies)}\n`
  })
}

/**
 * Antigravity PreInvocation (before every model call) and Stop (turn end). Injected steps stay in the chat, so a
 * notice goes out only when its text differs from the last one sent to this chat (`antigravity-CHAT.last`, a
 * hash). PreInvocation injects a system message only for urgent mail and clears the idle marker; Stop continues the
 * turn once with the notice for urgent or reply-needed mail (FYI mail alone never continues a turn), else marks the chat idle (`antigravity-CHAT.idle`) for the daemon's wake. A subagent call (empty
 * `lastUserInput`) never rejoins and shows no sender warnings.
 * ponytail: the text names counts and first IDs per thread, not every unread ID, so a read and an arrival in
 * one thread that keep both can stay silent until the next change.
 */
async function antigravity(input: ReturnType<typeof hookInput>, chat: string, binPath: string): Promise<object> {
  const folder = wakePath(daemonHome())
  const stop = input.hookEventName === "Stop"
  const idle = join(folder, `antigravity-${chat}.idle`)
  if (!stop) await rm(idle, { force: true })
  // agy fires no SessionStart on resume: a main-chat model call rejoins an offline teammate (subagent calls never do).
  const main = !stop && input.lastUserInput !== ""
  const found = await notice("antigravity", chat, binPath, main, main, stop ? Show.Waking : Show.Urgent)
  const last = join(folder, `antigravity-${chat}.last`)
  if (found === "") await rm(last, { force: true })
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

/**
 * A session hook (Claude `--watch`/`--end`, Codex `--start`) or the OpenCode TUI plugin reports a chat opened or ended
 * in this process. Only Claude's end ends the binding (its process is gone); an OpenCode chat stays wakeable in the
 * shared service. A store-less home does nothing. The pane binding and any handoff stay.
 */
async function chatEvent(harness: string, chat: string, event: ChatEvent, title: unknown, binPath: string): Promise<void> {
  const env = callerEnv()
  if (!NAME_RE.test(chat) || !(CHAT_KINDS as readonly string[]).includes(harness) || !existsSync(join(env.home, "ttt.sqlite"))) return
  // A chat start gets one fresh lookup: the chat may have joined, or been resumed, since its marker was written.
  if (event === ChatEvent.Start) await rm(outsideMarker(env.home, harness, chat), { force: true })
  const client = await loadClientSettings(env, binPath)
  const tmux = new Tmux(client.settings.tmux)
  await withBase(client, tmux, binPath, async(ctx) => {
    await chatSession(ctx, tmux, { event, harness: harness as ChatKind, chat, title: typeof title === "string" && title.trim() !== "" ? title : undefined, endsBinding: harness === "claude" })
  })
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
  let out = `ttt: ${eligible} unread for ${noticeLabel(actor)}. Run: ttt read\n`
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

/** SESSION:NAME; names have no length limit, so a long label is shortened to keep the notice within budget. */
function noticeLabel(actor: { session: string; teammate: string }): string {
  const label = `${actor.session}:${actor.teammate}`
  return label.length > LABEL_CHARS ? `${label.slice(0, LABEL_CHARS - 3)}...` : label
}


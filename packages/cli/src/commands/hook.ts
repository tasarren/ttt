import { NATIVE_HARNESSES } from "@ttt/board"
import type { DirectoryDataV1, NoticesData } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { baseContext, boundTeammate, closeContext, query, seatContext } from "../context.ts"
import { daemonHome, resolveSettings } from "../settings.ts"

/** Whole-run budget including autostart (FND-127); the installed hook timeout is 20 s. */
const HOOK_DEADLINE_MS = 15_000
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50
/** A chat ID that names a file in the wake folder; the same rule `ttt join` applies to the trigger path. */
const SAFE_FILE = /^[A-Za-z0-9_-]+$/

/**
 * `ttt hook claude|codex|opencode [SESSION_ID]`: one receipt-neutral notice of the caller's eligible unread mail
 * for a harness prompt hook (REQ-28). Claude and Codex pass hook JSON on stdin; the OpenCode plugin passes the
 * chat ID. The chat ID decides (DEC-144); an unjoined chat gets one join reminder on every prompt (DEC-146).
 * Without a chat ID the registered pane decides. Never registers, never changes receipts, and always exits 0:
 * a failure is one stderr line, so the prompt always continues.
 * Claude wake hooks (REQ-41): `claude --watch` (SessionStart) names the chat's trigger in `watchPaths`;
 * `claude --wake` (FileChanged, asyncRewake) for its own trigger with mail writes `<trigger>.fired`, prints the
 * notice to stderr and exits 2, which wakes the idle chat. Anything else exits 0 with no output.
 */
export async function hook(argv: string[], binPath: string): Promise<void> {
  // ponytail: a hung daemon call is cut by exiting; an in-flight query has no effect on the store.
  setTimeout(() => {
    process.stderr.write(`ttt hook: no answer within ${HOOK_DEADLINE_MS} ms\n`)
    process.exit(0)
  }, HOOK_DEADLINE_MS).unref()
  process.exitCode = 0
  try {
    const [harness, ...rest] = argv
    if (!(NATIVE_HARNESSES as readonly (string | undefined)[]).includes(harness)) throw new Error(`usage: ttt hook ${NATIVE_HARNESSES.join("|")} [--watch|--wake]`)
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
    const found = await notice(String(harness), chat, binPath, true)
    if (found !== "") process.stdout.write(found)
  } catch(error) {
    process.stderr.write(`ttt hook: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

/** The caller's notice, or with `remind` the join reminder for an unjoined chat; "" when there is nothing to say. */
async function notice(harness: string, chat: string, binPath: string, remind: boolean): Promise<string> {
  const settings = await resolveSettings()
  const reminder = remind ? `ttt: this ${harness} chat has not joined a teammate. Run: ttt join [SESSION] --name NAME\n` : ""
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
    return result?.state === "active" && result.eligible > 0 ? render(result) : ""
  } finally {
    closeContext(ctx)
  }
}

/** The chat ID and, for FileChanged, the changed file from Claude or Codex hook JSON; malformed input names no chat. */
function hookInput(input: string): { chat: string; file?: unknown; event?: unknown } {
  try {
    const value = JSON.parse(input) as Record<string, unknown> | null
    const id = value?.["session_id"] ?? value?.["sessionID"]
    return { chat: typeof id === "string" ? id.trim() : "", file: value?.["file_path"], event: value?.["event"] }
  } catch {
    return { chat: "" }
  }
}

/** Plain text, at most NOTICE_BYTES: who, how many, which threads, and the read command. */
function render(notice: Extract<NoticesData["bindings"][number], { state: "active" }>): string {
  const { actor, eligible, threads, remainingThreads } = notice
  let out = `ttt: ${eligible} unread for ${actor.session}:${actor.teammate}. Run: ttt read\n`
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

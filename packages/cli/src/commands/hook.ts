import { NATIVE_HARNESSES } from "@ttt/board"
import type { DirectoryDataV1, NoticesData } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { baseContext, boundTeammate, closeContext, query, seatContext } from "../context.ts"
import { resolveSettings } from "../settings.ts"

/** Whole-run budget including autostart (FND-127); the installed hook timeout is 20 s. */
const HOOK_DEADLINE_MS = 15_000
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50

/**
 * `ttt hook claude|codex|opencode [SESSION_ID]`: one receipt-neutral notice of the caller's eligible unread mail
 * for a harness prompt hook (REQ-28). Claude and Codex pass hook JSON on stdin; the OpenCode plugin passes the
 * chat ID. The chat ID decides (DEC-144); an unjoined chat gets one join reminder on every prompt (DEC-146).
 * Without a chat ID the registered pane decides. Never registers, never changes receipts, and always exits 0:
 * a failure is one stderr line, so the prompt always continues.
 */
export async function hook(argv: string[], binPath: string): Promise<void> {
  // ponytail: a hung daemon call is cut by exiting; an in-flight query has no effect on the store.
  setTimeout(() => {
    process.stderr.write(`ttt hook: no answer within ${HOOK_DEADLINE_MS} ms\n`)
    process.exit(0)
  }, HOOK_DEADLINE_MS).unref()
  try {
    const text = await notice(argv, binPath)
    if (text !== "") process.stdout.write(text)
  } catch(error) {
    process.stderr.write(`ttt hook: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  process.exitCode = 0
}

async function notice(argv: string[], binPath: string): Promise<string> {
  const [harness, ...rest] = argv
  if (!(NATIVE_HARNESSES as readonly (string | undefined)[]).includes(harness)) throw new Error(`usage: ttt hook ${NATIVE_HARNESSES.join("|")}`)
  const chat = harness === "opencode" ? rest[0]?.trim() ?? "" : hookChat(process.stdin.isTTY ? "" : await text(process.stdin))
  const settings = await resolveSettings()
  const reminder = `ttt: this ${String(harness)} chat has not joined a teammate. Run: ttt join [SESSION] --name NAME\n`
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

/** The chat ID from Claude or Codex hook JSON; malformed or missing input names no chat. */
function hookChat(input: string): string {
  try {
    const value = JSON.parse(input) as Record<string, unknown> | null
    const id = value?.["session_id"] ?? value?.["sessionID"]
    return typeof id === "string" ? id.trim() : ""
  } catch {
    return ""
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

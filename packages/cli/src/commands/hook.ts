import { NATIVE_HARNESSES } from "@ttt/board"
import type { DirectoryDataV1, NativeHarness, NoticesData } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { boundTeammate, closeContext, explicitContext, query, seatContext } from "../context.ts"
import { resolveSettings } from "../settings.ts"

/** Whole-run budget including autostart (FND-127); the installed hook timeout is 20 s. */
const HOOK_DEADLINE_MS = 15_000
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50

/**
 * `ttt hook claude|codex|opencode [SESSION_ID]`: one receipt-neutral notice of the caller's eligible unread mail
 * for a harness prompt hook (REQ-28). Claude and Codex pass hook JSON on stdin; the OpenCode plugin passes the
 * chat ID. A registered pane wins over the chat. Prints nothing when there is no mail or no caller, never
 * registers, and always exits 0: a failure is one stderr line, so the prompt always continues.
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
  const chat = harness === "opencode" ? rest[0] ?? "" : hookChat(process.stdin.isTTY ? "" : await text(process.stdin))
  const settings = await resolveSettings()
  // A home without a store holds no caller; never start the daemon just to learn that.
  if (!existsSync(join(settings.home, "ttt.sqlite"))) return ""
  const tmux = new Tmux(settings.tmux)
  const seat = settings.tmux.enabled ? await tmux.identity.detect(settings.currentPane).catch(() => null) : null
  if (seat === null && chat === "") return ""
  const ctx = explicitContext(settings, tmux, binPath, { session: "", teammate: "" })
  try {
    const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    const held = seat === null ? undefined : boundTeammate((await seatContext(settings, tmux, binPath, seat, seat.windowName)).claim!, found)
    const binding = held === undefined
      ? found.bindings.find((item) => item.kind === harness as NativeHarness && item.descriptor === chat && chat !== "")
      : found.bindings.find((item) => item.teammateId === held.id)
    if (binding === undefined) return ""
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

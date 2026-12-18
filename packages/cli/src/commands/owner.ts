import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { promisify } from "node:util"

import { CliError, usageError } from "@ttt/core"
import type { CliContext } from "../cli-context.ts"

const exec = promisify(execFile)
const TEXT_LIMIT = 200
const URGENCY = { INFO: "low", WARN: "normal", URGENT: "critical" } as const
type Level = keyof typeof URGENCY

/**
 * `ttt send owner`: one desktop notification for the human through `notify-send`, run with no shell. No board
 * message, receipt or daemon call. The file is named, never read. ponytail: Linux desktops only (libnotify).
 */
export async function notifyOwner(ctx: CliContext, options: { subject?: string | undefined; level?: string | undefined; file?: string | undefined }, words: string[] | undefined): Promise<void> {
  const level = (options.level ?? "WARN").toUpperCase()
  if (!(level in URGENCY)) throw usageError("--level must be INFO, WARN or URGENT")
  const text = words?.join(" ").trim() ?? ""
  const file = options.file === undefined ? undefined : resolve(options.file)
  if (file !== undefined && !existsSync(file)) throw new CliError(`file not found: ${file}`, 2)
  if (text === "" && file === undefined) throw usageError("usage: ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]")
  const sender = `${ctx.session}:${ctx.senderName}`
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
  const body = [time, ...file === undefined ? [] : [`Check: ${file}`], ...text === "" ? [] : [text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}...` : text]].join("\n")
  const args = ["--app-name=ttt", "--expire-time=0", `--urgency=${URGENCY[level as Level]}`, "--",
    options.subject === undefined ? sender : `${sender}: ${options.subject}`, escape(body)]
  try {
    await exec("notify-send", args, { timeout: 10_000 })
  } catch(error) {
    const failed = error as { code?: unknown; stderr?: string; message?: string }
    throw new CliError(failed.code === "ENOENT" ? "notify-send not found; install libnotify to notify the owner"
      : `notify-send failed: ${failed.stderr?.trim() || failed.message || String(error)}`, 1)
  }
  process.stdout.write("notified owner\n")
}

/** notify-send bodies are markup: show `& < >` as text. */
function escape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

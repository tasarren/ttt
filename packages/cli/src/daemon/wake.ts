import { execFile } from "node:child_process"
import { stat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import type { DeliveryAttempt } from "@ttt/board"
import { codexEnv } from "../settings.ts"
import { claudeWake } from "./claude-wake.ts"

const exec = promisify(execFile)
type Wake = NonNullable<DeliveryAttempt["wake"]>

/** SPEC errors and limits: each route call gets 10 s. */
export const WAKE_TIMEOUT_MS = 10_000

/**
 * Asks the chat's route to start or steer a turn with `text` (REQ-34, REQ-35). Resolves when the route
 * accepted; throws a message without password, token or body when it refused or was unavailable.
 */
export async function wakeChat(wake: Wake, text: string, urgent: boolean, token: string, signal: AbortSignal): Promise<void> {
  const route = JSON.parse(wake.route) as Record<string, string>
  switch (wake.kind) {
    case "opencode": return opencode(route["registration"]!, wake.chat, { id: token, text, delivery: urgent ? "steer" : "queue" }, signal)
    case "codex": return codex(route["codexHome"]!, route["cwd"]!, wake.chat, text, signal)
    case "claude": return claudeWake(wake, text, signal)
    default: throw new Error(`no wake route for ${wake.kind}`)
  }
}

/** The password is read from the 0600 registration at each attempt and never stored (REQ-37). */
async function opencode(registration: string, chat: string, body: { id: string; text: string; delivery: string }, signal: AbortSignal): Promise<void> {
  const { url, password } = JSON.parse(await readFile(registration, "utf8")) as { url?: unknown; password?: unknown }
  if (typeof url !== "string") throw new Error(`no service url in ${registration}`)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (typeof password === "string") headers["authorization"] = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const response = await fetch(`${url.replace(/\/$/, "")}/api/session/${encodeURIComponent(chat)}/synthetic`,
    { method: "POST", headers, body: JSON.stringify(body), signal })
  await response.body?.cancel()
  if (!response.ok) throw new Error(`OpenCode service answered HTTP ${response.status}`)
}

/** Without the daemon's control socket `codex queue` starts an embedded server and reports a false success. */
async function codex(codexHome: string, cwd: string, chat: string, text: string, signal: AbortSignal): Promise<void> {
  const socket = join(codexHome, "app-server-control", "app-server-control.sock")
  if (!(await stat(socket).catch(() => null))?.isSocket()) throw new Error(`no Codex app-server control socket at ${socket}`)
  let stdout: string
  try {
    ({ stdout } = await exec("codex", ["queue", "--thread", chat, "--cd", cwd, "--message", text], { env: codexEnv(codexHome), signal }))
  } catch(error) {
    const failed = error as { code?: unknown; name?: string }
    throw new Error(failed.name === "AbortError" ? "codex queue timed out" : `codex queue failed (${String(failed.code)})`, { cause: error })
  }
  if (!stdout.includes("Queued message")) throw new Error("codex queue did not report a queued message")
}

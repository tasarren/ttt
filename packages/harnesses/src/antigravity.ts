import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { NAME_RE, wakePath } from "@ttt/core"
import type { SeatDescriptor, SeatProbe, Settings } from "@ttt/core"

const exec = promisify(execFile)

/**
 * The Antigravity wake route of this process's agy chat: `{file, agentapi}`, or null without an agy chat.
 * The file `<TTT_HOME>/wake/antigravity-CHAT.route` (0600) holds the language server address and CSRF token
 * of the agy process this agent shell belongs to, so SQLite never stores the secret.
 */
export async function saveAntigravityRoute(settings: Settings): Promise<Record<string, string> | null> {
  const chat = settings.chats.find((item) => item.harness === "antigravity")?.chat
  if (chat === undefined || !NAME_RE.test(chat)) return null
  const folder = wakePath(settings.home)
  const file = join(folder, `antigravity-${chat}.route`)
  const server = settings.antigravityServer
  if (server !== null) {
    const text = `${JSON.stringify(server)}\n`
    if (await readFile(file, "utf8").catch(() => "") !== text) {
      await mkdir(folder, { recursive: true })
      await writeFile(file, text, { mode: 0o600 })
    }
  }
  return { file, agentapi: join(settings.routeHomes.antigravityHome, "bin", "agentapi") }
}

/**
 * Seat probe for Antigravity chats: returns true when `<presenceDir>/<chat>.lock` exists
 * and `flock -n` acquires it, proving no agy process still holds the chat.
 * ponytail: Linux `flock`; a missing `flock` binary returns false (never releases).
 */
export function createAntigravitySeatProbe(presenceDir: string): SeatProbe {
  return async(seat: SeatDescriptor): Promise<boolean> => {
    if (seat.kind !== "antigravity") return false
    const lock = join(presenceDir, `${seat.descriptor}.lock`)
    if (!existsSync(lock)) return false
    try {
      await exec("flock", ["-n", lock, "true"])
      return true
    } catch {
      return false
    }
  }
}

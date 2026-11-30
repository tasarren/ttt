import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { NAME_RE } from "@ttt/board"

import { wakePath } from "./settings.ts"
import type { Settings } from "./settings.ts"

/**
 * The Antigravity wake route of this process's agy chat: `{file, agentapi}`, or null without an agy chat. The file
 * `<TTT_HOME>/wake/antigravity-CHAT.route` (0600) holds the language server address and CSRF token of the agy
 * process this agent shell belongs to, so SQLite never stores the secret. Only the agent's tool shell has both
 * values, and a resumed chat runs in a new agy process, so every `ttt` command there rewrites a changed file.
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

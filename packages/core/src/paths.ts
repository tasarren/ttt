import { access } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"

import type { ChatKind } from "./constants.ts"

/** Highest priority first. Old `settings.json(c)` is migration input only, never read at runtime. */
export const CONFIG_FILES = ["config.jsonc", "config.json"] as const

/** The tool environment each native harness gives the commands its agent runs. */
export const CHAT_ENV: Record<ChatKind, string> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  opencode: "OPENCODE_SESSION_ID",
  antigravity: "ANTIGRAVITY_CONVERSATION_ID",
  shell: "TTT_CHAT",
}

/** Default TTT home directory when `TTT_HOME` is unset. */
export function defaultHome(userHome: string = homedir()): string {
  return join(userHome, ".ttt")
}

/** SQLite store file inside a TTT home. */
export function storePath(home: string): string {
  return join(home, "ttt.sqlite")
}

/** Control Unix socket path inside a TTT home. */
export function controlSocketPath(home: string): string {
  return join(home, "control.sock")
}

/** Application API Unix socket path inside a TTT home. */
export function apiSocketPath(home: string): string {
  return join(home, "api.sock")
}

/** Separate SQLite lifetime ownership lock database inside a TTT home. */
export function ownerLockPath(home: string): string {
  return join(home, "owner.db")
}

/** Recovery directory inside a TTT home. */
export function recoveryDir(home: string): string {
  return join(home, "recovery")
}

/** A file in the home's `wake` folder (the folder itself with no name): triggers, route, idle and title markers. */
export function wakePath(home: string, file = ""): string {
  return join(home, "wake", file)
}

/** Empty file: this chat is outside ttt; its hooks stay silent with no daemon call until a join or a chat start. */
// ponytail: markers are never pruned (one empty file per outside chat); prune at daemon start if the folder grows.
export function outsideMarker(home: string, harness: string, chat: string): string {
  return wakePath(home, `outside-${harness}-${chat}`)
}

/** Installer targets for `ttt setup`. Passed into setup handlers so they never read `process.env`. */
export interface SetupPaths {
  home: string
  cwd: string
  codexHome: string
  xdgConfigHome: string
  opencodeConfig?: string
}

/** The first word of `bin` resolved like a shell would: absolute/path as is, else each PATH entry (no subprocess). */
export async function findBinary(bin: string, pathEnv: string | undefined): Promise<string | undefined> {
  const program = bin.trim().split(/\s+/)[0]
  if (!program) return undefined
  const candidates = isAbsolute(program) || program.includes("/")
    ? [program]
    : (pathEnv ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, program))
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // Not here; try the next PATH entry.
    }
  }
  return undefined
}

import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { CHAT_ENV, outsideMarker, wakePath } from "@ttt/core"
import type { CallerEnv, ChatKind, QuietWindow, SetupPaths } from "@ttt/core"

export { outsideMarker, wakePath }
export type { CallerEnv, SetupPaths }

/**
 * Normal reply-needed mail wakes 10 s after the recipient's newest pending one, at most 60 s after its first.
 * ponytail: fixed, no setting; add one or a burst rule if measurements show split bursts. `TTT_TEST_QUIET_MS`
 * (tests only) shortens it to N ms quiet and 6N ms at most.
 */
export function quietWindow(env: NodeJS.ProcessEnv = process.env): QuietWindow {
  const test = Number(env["TTT_TEST_QUIET_MS"])
  return Number.isSafeInteger(test) && test > 0 ? { quietMs: test, maxMs: 6 * test } : { quietMs: 10_000, maxMs: 60_000 }
}

export function setupPaths(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): SetupPaths {
  const home = resolve(env["HOME"]?.trim() || homedir())
  const codexHome = env["CODEX_HOME"]?.trim()
  const xdgConfigHome = env["XDG_CONFIG_HOME"]?.trim()
  const opencodeConfig = env["OPENCODE_CONFIG"]?.trim()
  return {
    home,
    cwd: resolve(cwd),
    codexHome: resolve(codexHome || join(home, ".codex")),
    xdgConfigHome: resolve(xdgConfigHome || join(home, ".config")),
    ...(opencodeConfig ? { opencodeConfig: resolve(opencodeConfig) } : {}),
  }
}

export function daemonHome(env: NodeJS.ProcessEnv = process.env): string {
  return env["TTT_HOME"] ?? join(homedir(), ".ttt")
}

/**
 * The only place ttt reads `process.env` for a caller: `TTT_HOME`, `TMUX_PANE`, `PATH`, `CHAT_ENV`,
 * route homes and agy server credentials. Never touches disk.
 */
export function callerEnv(env: NodeJS.ProcessEnv = process.env): CallerEnv {
  const home = daemonHome(env)
  const all = Object.entries(CHAT_ENV).flatMap(([harness, name]) => {
    const chat = env[name]?.trim()
    return chat === undefined || chat === "" ? [] : [{ harness: harness as ChatKind, chat }]
  })
  // agy keeps the chat variables of the harness that started it, so its own chat is the innermost one.
  const chats = all.some((item) => item.harness === "antigravity") ? all.filter((item) => item.harness === "antigravity") : all
  const user = env["HOME"]?.trim() || homedir()
  const routeHomes = {
    opencodeState: join(env["XDG_STATE_HOME"]?.trim() || join(user, ".local", "state"), "opencode"),
    codexHome: resolve(env["CODEX_HOME"]?.trim() || join(user, ".codex")),
    antigravityHome: join(user, ".gemini", "antigravity-cli"),
  }
  const address = env["ANTIGRAVITY_LS_ADDRESS"]?.trim()
  const token = env["ANTIGRAVITY_CSRF_TOKEN"]?.trim()
  const antigravityServer = address && token ? { address, token } : null
  const remoteUrl = env["TTT_REMOTE_URL"]?.trim()
  const remoteToken = env["TTT_REMOTE_TOKEN"]?.trim()
  return {
    home,
    currentPane: env["TMUX_PANE"]?.trim() || undefined,
    path: env["PATH"],
    chats,
    routeHomes,
    antigravityServer,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(remoteToken ? { remoteToken } : {}),
  }
}

/** The daemon's environment with the chat's `CODEX_HOME`, for `codex queue`. */
export function codexEnv(codexHome: string): NodeJS.ProcessEnv {
  return { ...process.env, CODEX_HOME: codexHome }
}

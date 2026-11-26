import { Tmux } from "@ttt/tmux"

import { TTT_VERSION } from "./version.ts"
import type { TmuxContext } from "@ttt/tmux"

import { existsSync } from "node:fs"
import { join } from "node:path"

import { CliError } from "./cli-error.ts"
import { baseContext, closeContext, nativeContext } from "./context.ts"
import { resolveSettings } from "./settings.ts"
import type { Settings } from "./settings.ts"

/**
 * What `ttt create` and `ttt tmux` need. Lighter than `Context`: no board, no sender identity, and it
 * works outside tmux (setup creates the session that does not exist yet). `--session` alone is
 * accepted here because no mailbox is involved.
 */
export interface TmuxVerbContext {
  settings: Settings
  tmux: Tmux
  /** The session named by `--session`, else the one we run in, else undefined (outside tmux). */
  session: string | undefined
  /** Our own pane and window when detectable; undefined outside tmux. */
  self: TmuxContext | undefined
  /** Path of this executable, used to build the normalize hook command. */
  binPath: string
  /** The running ttt's version, for skill freshness checks. */
  version: string
}

export type TmuxVerb = (argv: string[], ctx: TmuxVerbContext) => Promise<void>

/** Every tmux consumer calls this before constructing a client, detecting a pane or running tmux. */
export function assertTmuxEnabled(settings: Settings): void {
  if (!settings.tmux.enabled) throw new CliError("tmux is disabled by tmux.enabled: false in config", 2)
}

export async function createTmuxContext(sessionOverride: string | undefined, binPath: string): Promise<TmuxVerbContext> {
  const settings = await resolveSettings()
  assertTmuxEnabled(settings)
  const tmux = new Tmux(settings.tmux)
  await tmux.requireVersion()
  // Outside tmux there is nothing to detect; `setup` is expected to run from there.
  const detected = await tmux.identity.detect(settings.currentPane).catch(() => undefined)
  // A joined chat's session wins over TMUX_PANE: a harness service can hand its agents another session's pane.
  const joined = await chatSession(settings, tmux, binPath)
  const self = joined === undefined || detected?.session === joined ? detected : undefined
  const automatic = joined ?? self?.session
  if (sessionOverride !== undefined && sessionOverride === automatic) process.stderr.write("ttt: session is automatic here; omit global --session.\n")
  return { settings, tmux, session: sessionOverride ?? automatic, self, binPath, version: TTT_VERSION }
}

/** The session this process's joined chat belongs to; undefined with no chat, no store or no join. */
async function chatSession(settings: Settings, tmux: Tmux, binPath: string): Promise<string | undefined> {
  if (settings.chats.length === 0 || !existsSync(join(settings.home, "ttt.sqlite"))) return undefined
  const native = await nativeContext(baseContext(settings, tmux, binPath))
  if (native === null) return undefined
  closeContext(native)
  return native.session
}

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname, resolve } from "node:path"
import { promisify } from "node:util"

import { CliError } from "./cli-error.ts"

const execFileAsync = promisify(execFile)

/**
 * The project session for a folder: the main checkout's folder name (worktrees share it), else the folder's own.
 * Characters outside `[A-Za-z0-9_-]` become `-`; `/`, `$HOME` or a name with no letter or digit gives
 * `dir-` and 8 hex of the path's sha256, so every folder has a stable name.
 * ponytail: a subfolder outside git names its own session; walk up to a marker file if that splits teams.
 */
export async function projectSession(cwd = process.cwd()): Promise<string> {
  const root = await projectRoot(cwd)
  const name = basename(root).replace(/[^A-Za-z0-9_-]/g, "-")
  if (root === "/" || root === resolve(homedir()) || !/[A-Za-z0-9]/.test(name)) {
    return `dir-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`
  }
  return name
}

/** The project folder: the main checkout's top folder (worktrees share it), a submodule's own top level, else `cwd`. */
export async function projectRoot(cwd = process.cwd()): Promise<string> {
  const git = async(arg: string): Promise<string> => (await execFileAsync("git", ["rev-parse", "--path-format=absolute", arg], { cwd })).stdout.trim()
  // A worktree's common dir is the main checkout's `.git`; a submodule's is `.git/modules/NAME`, so it uses its own top level.
  return git("--git-common-dir")
    .then(async(common) => basename(common) === ".git" ? dirname(common) : git("--show-toplevel"))
    .catch(() => resolve(cwd))
}

/**
 * R1 session order: the argument, else the `TMUX_PANE` session, else the joined chat's, else the project.
 * A chat joined in one session whose pane sits in another is refused without the argument.
 */
export async function pickSession(given: string | undefined, pane: { session: string; paneId: string } | undefined,
  joined: string | undefined): Promise<string> {
  if (given !== undefined) return given
  if (pane !== undefined && joined !== undefined && pane.session.toLowerCase() !== joined.toLowerCase()) {
    throw new CliError(`this chat is joined in ${joined} but TMUX_PANE ${pane.paneId} is in ${pane.session}; name the session`, 2)
  }
  return pane?.session ?? joined ?? projectSession()
}

import { usageError } from "../../cli-error.ts"
import { createTmuxContext } from "../../tmux-context.ts"
import type { TmuxVerb, TmuxVerbContext } from "../../tmux-context.ts"
import type { ViewContext } from "../../context.ts"
import { capture } from "../capture.ts"
import { panes } from "../panes.ts"
import { windows } from "../windows.ts"
import { doctor } from "./doctor.ts"
import { close, create, rename, respawn } from "./lifecycle.ts"
import { normalizeWindow } from "./normalize-window.ts"
import { layout } from "./layout.ts"
import { record } from "./record.ts"
import { layouts, restore } from "./restore.ts"
import { save } from "./save.ts"
import { flash, popup, wait } from "./screen.ts"
import { setup } from "./setup.ts"
import { tree } from "./tree.ts"
import { interrupt, press, type } from "./typing.ts"

const viewOf = (ctx: TmuxVerbContext): ViewContext => ({
  settings: ctx.settings,
  tmux: ctx.tmux,
  session: ctx.session ?? "",
  windowName: ctx.self?.windowName ?? "",
  senderName: ctx.self?.windowName ?? "",
})
const view = (run: (argv: string[], ctx: ViewContext) => Promise<void>): TmuxVerb => (argv, ctx) => run(argv, viewOf(ctx))

const VERBS: Record<string, TmuxVerb> = {
  create,
  capture: view(capture),
  windows: view(windows),
  panes: view(panes),
  setup,
  save,
  restore,
  layouts,
  layout,
  record,
  doctor,
  tree,
  close,
  rename,
  respawn,
  type,
  press,
  interrupt,
  wait,
  popup,
  flash,
  "_normalize-window": normalizeWindow,
}

export const TMUX_USAGE = `  ttt tmux create [--window NAME] [--shell|--harness [NAME]]
  ttt tmux capture TARGET [--lines COUNT] [--raw] [--grep PATTERN] [--around PATTERN] [--context COUNT]
  ttt tmux windows                              ttt tmux panes [--window NAME] [--json]
  ttt tmux setup [--name SESSION] [--layout NAME] [--profile NAME] [--cwd DIR] [--non-interactive]
  ttt tmux save NAME [--force]                  ttt tmux restore NAME [--as SESSION] [--cwd DIR]
  ttt tmux layouts [--json]                     ttt tmux tree [--json]
  ttt tmux layout import PATH [--name NAME] [--force]
  ttt tmux layout export NAME PATH [--force]
  ttt tmux record import PATH [--force]         ttt tmux record export SESSION PATH [--force]
  ttt tmux doctor [--json] [--strict]
  ttt tmux close NAME                           ttt tmux respawn NAME [-- COMMAND]
  ttt tmux close --pane TARGET
  ttt tmux rename OLD NEW                       (refused once OLD has a mailbox: the name is the mailbox key)
  ttt tmux type TARGET -- TEXT                  ttt tmux press TARGET KEY
  ttt tmux interrupt TARGET                     ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]
TARGET is NAME (the agent's pane), NAME.N (pane index N) or %id.
An unregistered window receives through its first pane. Create new teammates with "ttt tmux create".
  ttt tmux popup [--title TEXT] [--width W] [--height H] [--cwd DIR] -- COMMAND
  ttt tmux flash -- TEXT
Outside tmux, put --session NAME before the command. "ttt tmux" verbs never touch the message board.`

/**
 * `ttt tmux VERB ...`: a separate composition root. These verbs never touch a mailbox, so
 * `--session` alone is accepted and running outside tmux is fine (setup creates the session).
 */
export async function runTmuxVerb(argv: string[], sessionOverride: string | undefined, binPath: string): Promise<void> {
  const [verb, ...rest] = argv
  if (verb === "--help" || verb === "-h" || verb === "help") {
    process.stdout.write(`${TMUX_USAGE}\n`)
    return
  }
  if (verb === "open" || verb === "split") throw usageError("use ttt tmux create --help to create windows and panes")
  const handler = verb === undefined ? undefined : VERBS[verb]
  if (!handler) throw usageError(`ttt tmux needs one of: ${Object.keys(VERBS).filter((name) => !name.startsWith("_")).join(", ")}`)
  const ctx = await createTmuxContext(sessionOverride, binPath)
  await handler(rest, ctx)
}

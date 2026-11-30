import { CliError, usageError } from "../../cli-error.ts"
import { createTmuxContext } from "../../tmux-context.ts"
import type { TmuxVerb, TmuxVerbContext } from "../../tmux-context.ts"
import type { ViewContext } from "../../context.ts"
import { capture } from "../capture.ts"
import { doctor } from "./doctor.ts"
import { close, create, respawn } from "./lifecycle.ts"
import { normalizeWindow } from "./normalize-window.ts"
import { layout } from "./layout.ts"
import { record } from "./record.ts"
import { restore } from "./restore.ts"
import { save } from "./save.ts"
import { wait } from "./screen.ts"
import { tree } from "./tree.ts"
import { press, type } from "./typing.ts"

const viewOf = (ctx: TmuxVerbContext): ViewContext => ({
  settings: ctx.settings,
  tmux: ctx.tmux,
  session: ctx.session,
  windowName: ctx.self?.windowName ?? "",
  senderName: ctx.self?.windowName ?? "",
})
const view = (run: (argv: string[], ctx: ViewContext) => Promise<void>): TmuxVerb => (argv, ctx) => run(argv, viewOf(ctx))

const VERBS: Record<string, TmuxVerb> = {
  create,
  capture: view(capture),
  save,
  restore,
  layout,
  record,
  doctor,
  tree,
  close,
  respawn,
  type,
  press,
  wait,
  "_normalize-window": normalizeWindow,
}

export const TMUX_USAGE = `  ttt tmux create [--window NAME] [--shell|--harness [NAME]]   ttt tmux create --help for options
  ttt tmux close NAME                           ttt tmux close --pane TARGET
  ttt tmux respawn NAME [-- COMMAND]
  ttt tmux capture TARGET [--lines COUNT] [--raw] [--grep PATTERN] [--around PATTERN] [--context COUNT]
  ttt tmux type TARGET -- TEXT                  ttt tmux press TARGET KEY   (C-c interrupts)
  ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]
  ttt tmux save NAME [--force]                  ttt tmux restore NAME [--name SESSION] [--cwd DIR]
  ttt tmux layout list [--json]                 ttt tmux layout import PATH [--name NAME] [--force]
  ttt tmux layout export NAME PATH [--force]
  ttt tmux record import PATH [--force]         ttt tmux record export SESSION PATH [--force]
  ttt tmux doctor [--json] [--strict]           ttt tmux tree [--json]
TARGET is NAME (a registered agent's pane), WINDOW.N (pane index N) or %id.
Outside tmux, add --session NAME after the verb. "ttt tmux" verbs never touch the message board.`

const VERB_HELP: Record<string, string> = {
  create: "usage: ttt tmux create --window NAME|auto [--shell | --harness [NAME] | --standalone] [--ready REGEX|none] [--ready-timeout SECONDS] [--cwd DIR] [-- COMMAND]\n       ttt tmux create --pane [NAME] [--shell | --harness [NAME] | --standalone] [--ready REGEX|none] [--ready-timeout SECONDS] [--in WINDOW] [--horizontal] [--size PERCENT] [--cwd DIR] [-- COMMAND]",
  capture: "usage: ttt tmux capture TARGET [--lines COUNT] [--raw] [--grep PATTERN] [--around PATTERN] [--context COUNT]",
  save: "usage: ttt tmux save NAME [--force]",
  restore: "usage: ttt tmux restore NAME [--name SESSION] [--cwd DIR]",
  layout: "usage: ttt tmux layout list [--json]\n       ttt tmux layout import PATH [--name NAME] [--force]\n       ttt tmux layout export NAME PATH [--force]",
  record: "usage: ttt tmux record import PATH [--force]\n       ttt tmux record export SESSION PATH [--force]",
  doctor: "usage: ttt tmux doctor [--json] [--strict]",
  tree: "usage: ttt tmux tree [--json]",
  close: "usage: ttt tmux close NAME\n       ttt tmux close --pane TARGET",
  respawn: "usage: ttt tmux respawn NAME [-- COMMAND]",
  type: "usage: ttt tmux type TARGET -- TEXT",
  press: "usage: ttt tmux press TARGET KEY",
  wait: "usage: ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]",
}

/**
 * `ttt tmux VERB [--session S] ...`: a separate composition root. These verbs never touch a mailbox, so
 * running outside tmux is fine with `--session` after the verb.
 */
export async function runTmuxVerb(argv: string[], binPath: string): Promise<void> {
  const [verb, ...rest] = argv
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    process.stdout.write(`${TMUX_USAGE}\n`)
    return
  }
  const handler = VERBS[verb]
  if (!handler) throw new CliError(`unknown tmux verb: ${verb} (see: ttt tmux --help)`, 2)
  if (rest[0] === "--help" || rest[0] === "-h") {
    const text = VERB_HELP[verb]
    if (text !== undefined) {
      process.stdout.write(`${text}\n`)
      return
    }
  }
  const { session, args } = takeSession(rest)
  const ctx = await createTmuxContext(session, binPath)
  await handler(args, ctx)
}

/** Pulls `--session S` out of the options (never out of the data after `--`). */
function takeSession(argv: string[]): { session: string | undefined; args: string[] } {
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length
  const at = argv.slice(0, end).indexOf("--session")
  if (at < 0) return { session: undefined, args: argv }
  const session = argv[at + 1]
  if (session === undefined || at + 1 >= end) throw usageError("--session needs a value")
  return { session, args: [...argv.slice(0, at), ...argv.slice(at + 2)] }
}

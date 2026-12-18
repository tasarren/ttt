import { cliCommand, commandBody } from "@ttt/cli-kit"
import type { CommandScope } from "@ttt/cli-kit"
import { CliError, errorMessage } from "@ttt/core"
import type { CommandContext } from "@ttt/core"
import type { Command } from "commander"

import { capture } from "./capture.ts"
import type { CaptureOptions } from "./capture.ts"
import { doctor } from "./doctor.ts"
import { LAYOUT_USAGE, exportLayout, importLayout, listLayouts } from "./layout.ts"
import { close, create, respawn } from "./lifecycle.ts"
import type { CreateOptions } from "./lifecycle.ts"
import { normalizeWindow } from "./normalize-window.ts"
import { quiet } from "./quiet.ts"
import { RECORD_USAGE, exportRecord, importRecord } from "./record.ts"
import { restore } from "./restore.ts"
import { save } from "./save.ts"
import { wait } from "./screen.ts"
import { createSession } from "./setup.ts"
import { createTmuxContext, seatClaim } from "./tmux-context.ts"
import type { TmuxVerbContext } from "./tmux-context.ts"
import { tree } from "./tree.ts"
import { press, type } from "./typing.ts"

export const TMUX_USAGE = `  ttt tmux create [--window NAME] [--shell|--harness [NAME]]   ttt tmux create --help for options
  ttt tmux create-session NAME [--layout L] [--profile P] [--cwd DIR]
  ttt tmux close NAME                           ttt tmux close --pane TARGET
  ttt tmux respawn NAME [-- COMMAND]            ttt tmux quiet [--off]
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

const CREATE_USAGE = "usage: ttt tmux create --window NAME|auto [--shell | --harness [NAME] | --standalone] [--ready REGEX|none] "
  + "[--ready-timeout SECONDS] [--cwd DIR] [-- COMMAND]\n"
  + "       ttt tmux create --pane [NAME] [--shell | --harness [NAME] | --standalone] [--ready REGEX|none] "
  + "[--ready-timeout SECONDS] [--in WINDOW] [--horizontal] [--size PERCENT] [--cwd DIR] [-- COMMAND]"
const CAPTURE_USAGE = "usage: ttt tmux capture TARGET [--lines COUNT] [--raw] [--grep PATTERN] [--around PATTERN] [--context COUNT]"

/** A verb action: runs inside the root's scope with the `--session` the verb was given. */
type VerbRun = (ctx: TmuxVerbContext, verb: Command) => Promise<void>

/**
 * The `ttt tmux` subtree. Verbs never touch a mailbox, so they also run outside tmux with `--session` after the
 * verb. `--help` on the group or a verb prints usage without a runtime.
 */
export function buildTmuxCommand(scope: CommandScope): Command {
  const tmux = cliCommand("tmux", TMUX_USAGE, "panes, windows, layouts and session setup")
  const verb = (name: string, usage: string, run: VerbRun): Command => {
    const command = cliCommand(name, usage).option("--session <name>")
    command.action(async() => {
      await scope(async(base: CommandContext) => {
        const options = command.opts<{ session?: string }>()
        await run(await createTmuxContext(base, options.session), command)
      })
    })
    tmux.addCommand(command)
    return command
  }

  verb("create", CREATE_USAGE, (ctx, command) => create(ctx, command.opts<CreateOptions>(), commandBody(command).body))
    .argument("[command...]")
    .option("--window <name>")
    .option("--pane [name]")
    .option("--in <window>")
    .option("--harness [name]")
    .option("--shell")
    .option("--standalone")
    .option("--ready <regex>")
    .option("--ready-timeout <seconds>")
    .option("--horizontal")
    .option("--size <percent>")
    .option("--cwd <dir>")
  verb("capture", CAPTURE_USAGE, (ctx, command) => capture(ctx, String(command.args[0]), command.opts<CaptureOptions>()))
    .argument("<target>")
    .option("--lines <count>")
    .option("--raw")
    .option("--grep <pattern>")
    .option("--around <pattern>")
    .option("--context <count>")
  verb("create-session", "usage: ttt tmux create-session NAME [--layout L] [--profile P] [--cwd DIR]",
    async(ctx, command) => {
      const name = String(command.args[0])
      const options = command.opts<{ layout?: string; profile?: string; cwd?: string }>()
      await createSession(ctx, {
        name,
        ...(options.layout !== undefined ? { layout: options.layout } : {}),
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      })
      try {
        const pane = (await ctx.tmux.inventory.listAllPanes()).find((item) => item.session === name)
        if (pane === undefined) throw new Error(`tmux session ${name} has no pane`)
        const boundName = await ctx.bindSession(name, await seatClaim(ctx.tmux, pane.pane, name, "session"))
        process.stdout.write(`session ${boundName} bound to tmux session ${name}\n`)
      } catch(error) {
        await ctx.tmux.sessions.kill(name).catch(() => undefined)
        if (error instanceof CliError) throw error
        throw new CliError(`tmux session ${name} removed: ${errorMessage(error)}`, 1)
      }
    })
    .argument("<name>")
    .option("--layout <layout>")
    .option("--profile <profile>")
    .option("--cwd <dir>")
  verb("quiet", "usage: ttt tmux quiet [--off]", (ctx, command) => quiet(ctx, command.opts<{ off?: boolean }>()))
    .option("--off")
  verb("save", "usage: ttt tmux save NAME [--force]", (ctx, command) => save(ctx, String(command.args[0]), command.opts()))
    .argument("<name>")
    .option("--force")
  verb("restore", "usage: ttt tmux restore NAME [--name SESSION] [--cwd DIR]",
    (ctx, command) => restore(ctx, String(command.args[0]), command.opts()))
    .argument("<layout>")
    .option("--name <session>")
    .option("--cwd <dir>")
  verb("doctor", "usage: ttt tmux doctor [--json] [--strict]", (ctx, command) => doctor(ctx, command.opts()))
    .option("--json")
    .option("--strict")
  verb("tree", "usage: ttt tmux tree [--json]", (ctx, command) => tree(ctx, command.opts()))
    .option("--json")
  verb("close", "usage: ttt tmux close NAME\n       ttt tmux close --pane TARGET",
    (ctx, command) => close(ctx, String(command.args[0]), command.opts()))
    .argument("<name>")
    .option("--pane")
  verb("respawn", "usage: ttt tmux respawn NAME [-- COMMAND]", (ctx, command) => {
    const { operands, body } = commandBody(command)
    return respawn(ctx, operands, body)
  }).argument("[words...]")
  verb("type", "usage: ttt tmux type TARGET -- TEXT", (ctx, command) => {
    const { operands, body } = commandBody(command)
    return type(ctx, operands, body)
  }).argument("[words...]")
  verb("press", "usage: ttt tmux press TARGET KEY", (ctx, command) => press(ctx, String(command.args[0]), String(command.args[1])))
    .argument("<target>")
    .argument("<key>")
  verb("wait", "usage: ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]",
    (ctx, command) => wait(ctx, String(command.args[0]), command.opts()))
    .argument("<target>")
    .option("--for <pattern>")
    .option("--timeout <seconds>")
  verb("_normalize-window", "usage: ttt tmux _normalize-window @id", (ctx, command) => normalizeWindow(ctx, String(command.args[0])))
    .argument("<window>")

  const layout = cliCommand("layout", LAYOUT_USAGE)
  tmux.addCommand(layout)
  layout.addCommand(verbCommand(scope, "list", LAYOUT_USAGE, (ctx, command) => listLayouts(ctx, command.opts()))
    .option("--json"))
  layout.addCommand(verbCommand(scope, "import", LAYOUT_USAGE, (ctx, command) => importLayout(ctx, String(command.args[0]), command.opts()))
    .argument("<path>")
    .option("--name <name>")
    .option("--force"))
  layout.addCommand(verbCommand(scope, "export", LAYOUT_USAGE,
    (ctx, command) => exportLayout(ctx, String(command.args[0]), String(command.args[1]), command.opts()))
    .argument("<name>")
    .argument("<path>")
    .option("--force"))

  const record = cliCommand("record", RECORD_USAGE)
  tmux.addCommand(record)
  record.addCommand(verbCommand(scope, "import", RECORD_USAGE, (ctx, command) => importRecord(ctx, String(command.args[0]), command.opts()))
    .argument("<path>")
    .option("--force"))
  record.addCommand(verbCommand(scope, "export", RECORD_USAGE,
    (ctx, command) => exportRecord(ctx, String(command.args[0]), String(command.args[1]), command.opts()))
    .argument("<session>")
    .argument("<path>")
    .option("--force"))
  return tmux
}

/** A nested verb (`layout list`, `record import`) with the same `--session` handling as a top-level verb. */
function verbCommand(scope: CommandScope, name: string, usage: string, run: VerbRun): Command {
  const command = cliCommand(name, usage).option("--session <name>")
  return command.action(async() => {
    await scope(async(base) => {
      await run(await createTmuxContext(base, command.opts<{ session?: string }>().session), command)
    })
  })
}

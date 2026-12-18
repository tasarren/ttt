import { CliError } from "@ttt/core"

import { OptionScope, UserOption } from "../options.ts"
import type { TmuxVerbContext } from "./tmux-context.ts"

/**
 * `ttt tmux quiet [--off]`: marks `@ttt_gui=1` on the active pane so paste notifications are suppressed;
 * `--off` clears it.
 */
export async function quiet(ctx: TmuxVerbContext, options: { off?: boolean }): Promise<void> {
  const paneId = ctx.self?.paneId
  if (paneId === undefined) {
    throw new CliError("ttt tmux quiet must be run inside a tmux pane", 2)
  }
  const optionRef = { scope: OptionScope.Pane, target: paneId, key: UserOption.Gui } as const
  if (options.off === true) {
    await ctx.tmux.options.unset(optionRef)
    process.stdout.write(`cleared quiet mode on ${paneId}\n`)
    return
  }
  await ctx.tmux.options.set(optionRef, "1")
  process.stdout.write(`enabled quiet mode on ${paneId}\n`)
}

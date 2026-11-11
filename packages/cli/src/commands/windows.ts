import { compareWindowIds } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import type { ViewContext } from "../context.ts"

/**
 * `ttt windows`: one line per window in this session with the agents seated in it, so agents can
 * discover names. A window without agents shows `-`. Panes in detail: `ttt panes`.
 */
export const windows = async(argv: string[], ctx: ViewContext): Promise<void> => {
  const { positionals } = parseCommandArgs(argv, {} as const)
  if (positionals.length > 0) throw usageError("usage: ttt windows")
  const listed = await ctx.tmux.inventory.listWindows(ctx.session)
  const live = await ctx.tmux.inventory.listAllPanes()
  listed.sort((a, b) => a.name.localeCompare(b.name) || compareWindowIds(a.id, b.id))
  const lines = listed.map((window) => {
    const agents = live.filter((pane) => pane.windowId === window.id && pane.agent !== undefined).sort((a, b) => a.index - b.index)
      .map((pane) => (pane.agent === ctx.senderName ? `${pane.agent} (you)` : pane.agent))
    return `${window.name}\t${window.id}\t${agents.length > 0 ? agents.join(", ") : "-"}`
  })
  process.stdout.write(`${lines.join("\n")}\n`)
}

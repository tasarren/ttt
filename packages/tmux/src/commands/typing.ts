import { usageError } from "@ttt/core"
import type { TmuxVerbContext } from "./tmux-context.ts"
import { requireTypable, resolvePaneTarget } from "./target.ts"

/** `ttt tmux type TARGET -- TEXT`: bracketed paste into a pane (`NAME`, `NAME.N`, `%id`), no Enter. Messages go through `ttt send`. */
export async function type(ctx: TmuxVerbContext, operands: string[], body: string[] | undefined): Promise<void> {
  const [name, ...extra] = operands
  if (name === undefined || extra.length > 0 || body === undefined || body.length === 0) {
    throw usageError("usage: ttt tmux type TARGET -- TEXT (TARGET: NAME, NAME.N or %id)")
  }
  const target = await resolvePaneTarget(ctx, name)
  await requireTypable(ctx, target)
  await ctx.tmux.input.type(target.paneId, body.join(" "))
  process.stdout.write(`typed into ${name} pane ${target.paneId}\n`)
}

/** `ttt tmux press TARGET KEY`: one tmux key name (`Enter`, `Escape`, `C-c`, `M-x`, ...). */
export async function press(ctx: TmuxVerbContext, name: string, key: string): Promise<void> {
  const target = await resolvePaneTarget(ctx, name)
  await requireTypable(ctx, target)
  await ctx.tmux.input.press(target.paneId, key)
  process.stdout.write(`pressed ${key} in ${name} pane ${target.paneId}\n`)
}

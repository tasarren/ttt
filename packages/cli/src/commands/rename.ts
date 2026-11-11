import { assertName } from "@ttt/board"
import type { RetainedResultV1 } from "@ttt/board"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"
import { registrationOf } from "../context.ts"

/** `ttt rename NEWNAME`: renames the caller only (DEC-132); ID, mailbox, history and bindings stay. */
export const rename: Handler = async(argv, ctx) => {
  const { positionals } = parseCommandArgs(argv, {} as const)
  const [name, ...extra] = positionals
  if (name === undefined || extra.length > 0) throw usageError("usage: ttt rename NEWNAME")
  await renameSelf(ctx, name)
}

/**
 * The DB rename commits first. Under tmux the caller's window follows when it carries the old name,
 * then the pane stamp; a tmux failure after the commit is reported, never rolled back.
 */
export async function renameSelf(ctx: Context, name: string): Promise<void> {
  try { assertName(name, "teammate name") } catch(error) { throw usageError(error instanceof Error ? error.message : String(error)) }
  const before = ctx.senderName
  const { outcome, complete } = await dispatch(ctx, "rename", { actor: await actorInput(ctx), name }, registrationOf(ctx))
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "rename" }>).data
  ctx.senderName = data.actor.teammate
  if (!data.changed) {
    process.stdout.write(`already named ${data.actor.teammate} (${data.actor.teammateId})\n`)
    return
  }
  process.stdout.write(`renamed ${data.previousName ?? before} to ${data.actor.teammate} (${data.actor.teammateId}); ${data.previousName ?? before} stays reserved for you\n`)
  if (ctx.senderPane === "") return
  try {
    // ponytail: a shared window keeps its name unless it carries the old teammate name; per-pane titles would need a stamp-only path.
    const live = await ctx.tmux.inventory.listAllPanes()
    const me = live.find((pane) => pane.pane === ctx.senderPane)
    if (me !== undefined && me.window === (data.previousName ?? before)) await ctx.tmux.windows.rename(me.windowId, data.actor.teammate)
    await ctx.tmux.panes.stamp(ctx.senderPane, live, { agent: data.actor.teammate })
  } catch(error) {
    throw new CliError(`rename committed, but the tmux window or stamp update failed: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
}

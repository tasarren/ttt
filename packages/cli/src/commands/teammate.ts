import { assertName, canonicalJson } from "@ttt/board"
import type { DirectoryDataV1, RetainedResultV1 } from "@ttt/board"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"
import { query, registrationOf } from "../context.ts"

/** `ttt teammate rename NEWNAME`: renames the caller only (DEC-132); ID, mailbox, history and bindings stay. */
export const teammate: Handler = async(argv, ctx) => {
  const { positionals } = parseCommandArgs(argv, {} as const)
  const [verb, name, ...extra] = positionals
  if (verb !== "rename" || name === undefined || extra.length > 0) throw usageError("usage: ttt teammate rename NEWNAME")
  await renameSelf(ctx, name)
}

/**
 * The DB rename commits first. Under tmux the caller's window follows when it carries the old name,
 * then the pane stamp; a tmux failure after the commit is reported, never rolled back.
 */
async function renameSelf(ctx: Context, name: string): Promise<void> {
  try { assertName(name, "teammate name") } catch(error) { throw usageError(error instanceof Error ? error.message : String(error)) }
  const before = ctx.senderName
  const { outcome, complete } = await dispatch(ctx, "rename", { actor: actorInput(ctx), name }, registrationOf(ctx))
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "rename" }>).data
  ctx.senderName = data.actor.teammate
  if (!data.changed) {
    process.stdout.write(`already named ${data.actor.teammate} (${data.actor.teammateId})\n`)
    return
  }
  process.stdout.write(`renamed ${data.previousName ?? before} to ${data.actor.teammate} (${data.actor.teammateId}); ${data.previousName ?? before} stays reserved for you\n`)
  const pane = await livePane(ctx, data.actor.teammateId)
  if (pane === undefined) { process.stdout.write("# no live tmux pane to update\n"); return }
  try {
    // ponytail: a shared window keeps its name unless it carries the old teammate name; per-pane titles would need a stamp-only path.
    const live = await ctx.tmux.inventory.listAllPanes()
    const seat = live.find((item) => item.pane === pane)
    if (seat !== undefined && seat.window === (data.previousName ?? before)) await ctx.tmux.windows.rename(seat.windowId, data.actor.teammate)
    await ctx.tmux.panes.stamp(pane, live, { agent: data.actor.teammate })
  } catch(error) {
    throw new CliError(`rename committed, but the tmux window or stamp update failed: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
}

/**
 * The caller's own pane: the verified seat of a pane caller, or for a joined chat the teammate's active tmux
 * binding when that exact pane is live on this server. No binding or tmux disabled makes no tmux call.
 */
async function livePane(ctx: Context, teammateId: string): Promise<string | undefined> {
  if (ctx.senderPane !== "") return ctx.senderPane
  if (!ctx.settings.tmux.enabled) return undefined
  const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
  const binding = found.bindings.find((item) => item.kind === "tmux" && item.teammateId === teammateId)
  if (binding === undefined) return undefined
  const seat = JSON.parse(binding.descriptor) as { pane: { id: string } }
  // Another server or a reused pane ID gives a different descriptor; that is no live pane here.
  const evidence = await ctx.tmux.identity.evidence(seat.pane.id).catch(() => undefined)
  if (evidence === undefined) return undefined
  const here = canonicalJson({ version: 1, kind: "tmux", server: evidence.server,
    session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane })
  return here === binding.descriptor ? seat.pane.id : undefined
}

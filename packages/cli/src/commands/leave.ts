import { existsSync } from "node:fs"
import { resolve } from "node:path"

import type { RetainedResultV1 } from "@ttt/board"
import { OptionScope, Tmux, UserOption, createRunner } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import type { Handler } from "../context.ts"
import { registrationOf } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"

const USAGE = "usage: ttt leave [--handoff PATH]"
const OPTIONS = { handoff: { type: "string" } } as const

/**
 * `ttt leave [--handoff PATH]`: the caller's chat and pane bindings end; teammate, mail and name stay. PATH is stored
 * for the next join of this teammate, never read. Pane stamps clear through the stored descriptor's socket, because
 * OpenCode strips TMUX_PANE; a pane that is already gone is skipped.
 */
export const leave: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, OPTIONS)
  if (positionals.length > 0) throw usageError(USAGE)
  const handoff = values.handoff === undefined ? null : resolve(values.handoff)
  if (handoff !== null && !existsSync(handoff)) throw new CliError(`handoff file not found: ${handoff}`, 2)
  const { outcome, complete } = await dispatch(ctx, "leave", { actor: actorInput(ctx), handoff, chat: null }, registrationOf(ctx))
  await complete()
  const { actor, panes } = (outcome.result as Extract<RetainedResultV1, { op: "leave" }>).data
  for (const descriptor of panes) {
    const { server, pane } = JSON.parse(descriptor) as { server: { socketPath: string }; pane: { id: string } }
    await new Tmux(ctx.settings.tmux, createRunner({ socketPath: server.socketPath }))
      .options.unset({ scope: OptionScope.Pane, target: pane.id, key: UserOption.Agent }).catch(() => undefined)
  }
  process.stdout.write(`left ${actor.session}:${actor.teammate}${handoff === null ? "" : ` (handoff ${handoff})`}\n`)
}

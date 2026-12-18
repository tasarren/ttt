import { existsSync } from "node:fs"
import { resolve } from "node:path"

import { CliError, parseCommandArgs, usageError } from "@ttt/core"
import type { RetainedResultV1 } from "@ttt/core"

import { registrationOf } from "../context.ts"
import type { Handler } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"

const USAGE = "usage: ttt leave [--handoff PATH]"
const OPTIONS = { handoff: { type: "string" } } as const

/**
 * `ttt leave [--handoff PATH]`: the caller's chat and pane bindings end; teammate, mail and name stay. PATH is stored
 * for the next join of this teammate, never read. Pane stamps clear through `cli.teammate.left` subscribers.
 */
export const leave: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, OPTIONS)
  if (positionals.length > 0) throw usageError(USAGE)
  const handoff = values.handoff === undefined ? null : resolve(values.handoff)
  if (handoff !== null && !existsSync(handoff)) throw new CliError(`handoff file not found: ${handoff}`, 2)
  const { outcome, complete } = await dispatch(ctx, "leave", { actor: actorInput(ctx), handoff, chat: null }, registrationOf(ctx))
  await complete()
  const { actor, panes } = (outcome.result as Extract<RetainedResultV1, { op: "leave" }>).data
  ctx.bus.emit("cli.teammate.left", { actor, panes, handoff })
  process.stdout.write(`left ${actor.session}:${actor.teammate}${handoff === null ? "" : ` (handoff ${handoff})`}\n`)
}

import { existsSync } from "node:fs"
import { resolve } from "node:path"

import { CliError, cliCommand } from "@ttt/core"
import type { RetainedResultV1 } from "@ttt/core"
import type { Command } from "commander"

import { registrationOf } from "../context.ts"
import type { CliScopes, Context } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"
import { COMMAND_USAGE } from "./usage.ts"

/**
 * `ttt leave [--handoff PATH]`: the caller's chat and pane bindings end; teammate, mail and name stay. PATH is stored
 * for the next join of this teammate, never read. Pane stamps clear through `cli.teammate.left` subscribers.
 */
export function leaveCommand(scopes: CliScopes): Command {
  return cliCommand("leave", COMMAND_USAGE.leave, "end this chat's and pane's binding")
    .option("--handoff <path>")
    .action(async(options: { handoff?: string }) => {
      await scopes.caller((ctx) => leave(ctx, options.handoff))
    })
}

async function leave(ctx: Context, handoffOption: string | undefined): Promise<void> {
  const handoff = handoffOption === undefined ? null : resolve(handoffOption)
  if (handoff !== null && !existsSync(handoff)) throw new CliError(`handoff file not found: ${handoff}`, 2)
  const { outcome, complete } = await dispatch(ctx, "leave", { actor: actorInput(ctx), handoff, chat: null }, registrationOf(ctx))
  await complete()
  const { actor, panes } = (outcome.result as Extract<RetainedResultV1, { op: "leave" }>).data
  ctx.bus.emit("cli.teammate.left", { actor, panes, handoff })
  process.stdout.write(`left ${actor.session}:${actor.teammate}${handoff === null ? "" : ` (handoff ${handoff})`}\n`)
}

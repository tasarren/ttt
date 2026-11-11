import { parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import type { Handler } from "../context.ts"
import { ensureRegistered } from "./messages.ts"
import { renameSelf } from "./rename.ts"

/** `ttt whoami`: the caller's session, name, window and pane; registers an unbound pane. `--rename` is `ttt rename`. */
export const whoami: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, { rename: { type: "string" } } as const)
  if (positionals.length > 0) throw usageError("usage: ttt whoami [--rename NEWNAME]")
  if (values.rename !== undefined) {
    await renameSelf(ctx, values.rename)
    return
  }
  await ensureRegistered(ctx)
  const lines = [`session: ${ctx.session}`, `name: ${ctx.senderName}`, `window: ${ctx.windowName}`]
  if (ctx.senderPane !== "") lines.push(`pane: ${ctx.senderPane}${ctx.claimed ? ` (registered now as ${ctx.senderName}: messages to that name land here)` : ""}`)
  process.stdout.write(`${lines.join("\n")}\n`)
}

import { parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import type { Handler } from "../context.ts"
import { ensureRegistered } from "./messages.ts"

/** `ttt whoami`: the caller's session, name, window and pane; registers an unbound pane. Rename is `ttt teammate rename`. */
export const whoami: Handler = async(argv, ctx) => {
  const { positionals } = parseCommandArgs(argv, {} as const)
  if (positionals.length > 0) throw usageError("usage: ttt whoami")
  await ensureRegistered(ctx)
  const lines = [`session: ${ctx.session}`, `name: ${ctx.senderName}`, `window: ${ctx.windowName}`]
  if (ctx.senderPane !== "") lines.push(`pane: ${ctx.senderPane}${ctx.claimed ? ` (registered now as ${ctx.senderName}: messages to that name land here)` : ""}`)
  process.stdout.write(`${lines.join("\n")}\n`)
}

import { cliCommand } from "@ttt/core"
import type { Command } from "commander"

import type { CliScopes } from "../context.ts"
import { ensureRegistered } from "./messages.ts"
import { COMMAND_USAGE } from "./usage.ts"

/** `ttt whoami`: the caller's session, name, window and pane; registers an unbound pane. Rename is `ttt teammate rename`. */
export function whoamiCommand(scopes: CliScopes): Command {
  return cliCommand("whoami", COMMAND_USAGE.whoami, "your session, name, window and pane").action(async() => {
    await scopes.caller(async(ctx) => {
      await ensureRegistered(ctx)
      const lines = [`session: ${ctx.session}`, `name: ${ctx.senderName}`, `window: ${ctx.windowName}`]
      if (ctx.senderPane !== "") {
        const note = ctx.claimed ? ` (registered now as ${ctx.senderName}: messages to that name land here)` : ""
        lines.push(`pane: ${ctx.senderPane}${note}`)
      }
      process.stdout.write(`${lines.join("\n")}\n`)
    })
  })
}

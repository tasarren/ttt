import { cliCommand } from "@ttt/cli-kit"
import type { Command } from "commander"

import type { CliScopes } from "../cli-context.ts"
import { ensureRegistered } from "./messages.ts"
import { COMMAND_USAGE } from "./usage.ts"

/** `ttt whoami`: the caller's session and name; registers an unbound seat. Rename is `ttt teammate rename`. */
export function whoamiCommand(scopes: CliScopes): Command {
  return cliCommand("whoami", COMMAND_USAGE.whoami, "your session and name").action(async() => {
    await scopes.caller(async(ctx) => {
      await ensureRegistered(ctx)
      const lines = [`session: ${ctx.session}`, `name: ${ctx.senderName}`]
      if (ctx.claimed) {
        lines.push(`status: registered now as ${ctx.senderName}`)
      }
      process.stdout.write(`${lines.join("\n")}\n`)
    })
  })
}

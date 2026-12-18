import type { Command } from "commander"

import type { CommandContext, TttModule } from "@ttt/core"

/**
 * Runs one command action inside a context the composition root opens and closes around it.
 * Implementations MUST stay lazy: never eagerly open a daemon connection unless the action calls `ctx.connect()`.
 */
export type CommandScope<Context extends CommandContext = CommandContext> = (run: (ctx: Context) => Promise<void>) => Promise<void>

/** A CLI command a module exports: its Commander subtree, whose actions run inside the root's scope. */
export interface CommandDef {
  readonly name: string
  build(scope: CommandScope): Command
}

/** A `TttModule` that also contributes Commander command subtrees to the CLI composition root. */
export interface CliModule extends TttModule {
  readonly commands?: readonly CommandDef[]
}

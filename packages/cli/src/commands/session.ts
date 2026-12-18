import { cliCommand } from "@ttt/cli-kit"
import { CliEvent, RuntimeBindingKind, assertNewName, checkName, pickSession, projectSession, usageError } from "@ttt/core"
import type { RetainedResultV1, SessionBindingRef } from "@ttt/core"
import type { Command } from "commander"

import { directoryOf, nativeContext, placeholder } from "../cli-context.ts"
import type { CliContext, CliScopes } from "../cli-context.ts"
import { dispatch } from "./messages.ts"
import { verbUsage } from "./usage.ts"

const SESSION_USAGE = `usage: ttt session create [--name NAME]
       ttt session rename [OLD] NEW
       ttt session list`

/** `ttt session create|rename|list`: pure board sessions (tmux session creation lives in `ttt tmux create-session`). */
export function sessionCommand(scopes: CliScopes): Command {
  const session = cliCommand("session", SESSION_USAGE, "create, rename or list sessions")
  session.addCommand(cliCommand("create", verbUsage(SESSION_USAGE, "create"))
    .option("--name <name>")
    .action(async(options: { name?: string }) => {
      await scopes.base((ctx) => create(ctx, options))
    }))
  session.addCommand(cliCommand("rename", verbUsage(SESSION_USAGE, "rename"))
    .argument("<names...>")
    .action(async(names: string[]) => {
      await scopes.base((ctx) => rename(ctx, names))
    }))
  session.addCommand(cliCommand("list", verbUsage(SESSION_USAGE, "list")).action(async() => {
    await scopes.base((ctx) => list(ctx))
  }))
  return session
}

async function create(ctx: CliContext, values: { name?: string }): Promise<void> {
  const name = values.name ?? await projectSession()
  checkName(() => { assertNewName(name, "session name") })
  const { outcome, complete } = await dispatch(ctx, "session-create", { actor: placeholder(), name })
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "session-create" }>).data
  process.stdout.write(data.changed ? `created session ${data.session.name}\n` : `session ${data.session.name} exists\n`)
}

/** Renames the board session and emits `cli.session.renamed` so `@ttt/tmux` renames its bound session when enabled. */
async function rename(ctx: CliContext, positionals: string[]): Promise<void> {
  if (positionals.length > 2) throw usageError(SESSION_USAGE)
  const to = positionals.at(-1)!
  checkName(() => { assertNewName(to, "session name") })
  let callerSession: string | undefined
  for (const resolver of ctx.registry.callerResolvers()) {
    const resolved = await resolver(ctx.settings, ctx).catch(() => null)
    if (resolved !== null && resolved.session !== "") {
      callerSession = resolved.session
      break
    }
  }
  const from = positionals.length === 2
    ? positionals[0]!
    : await pickSession(
      undefined,
      callerSession === undefined ? undefined : { session: callerSession, paneId: "" },
      (await nativeContext(ctx))?.session,
    )
  const { outcome, complete } = await dispatch(ctx, "session-rename", { actor: placeholder(), from, to })
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "session-rename" }>).data
  process.stdout.write(data.changed ? `renamed session ${data.previous} to ${data.session.name}\n` : `session already named ${data.session.name}\n`)
  const bindings: SessionBindingRef[] = data.tmux === null
    ? []
    : [{ kind: RuntimeBindingKind.Tmux, name: data.tmux.sessionId, socket: data.tmux.socketPath }]
  ctx.bus.emit(CliEvent.SessionRenamed, {
    session: data.session,
    previousName: data.previous,
    bindings,
  })
  await ctx.bus.flush()
}

/** `NAME  TEAMMATES`: lists board sessions and their teammate counts. */
async function list(ctx: CliContext): Promise<void> {
  const found = await directoryOf(ctx, null)
  const rows = [
    ["NAME", "TEAMMATES"],
    ...found.sessions.map((item) => [
      item.name,
      String(found.teammates.filter((teammate) => teammate.sessionId === item.id).length),
    ]),
  ]
  const width = Math.max(...rows.map((row) => row[0]!.length))
  process.stdout.write(`${rows.map((row) => `${row[0]!.padEnd(width)}  ${row[1]}`).join("\n")}\n`)
}

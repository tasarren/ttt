import { cliCommand } from "@ttt/cli-kit"
import { CliEvent, RuntimeBindingKind, assertNewName, checkName, pickSession, usageError } from "@ttt/core"
import type { RetainedResultV1 } from "@ttt/core"
import type { Command } from "commander"

import { directoryOf, nativeContext } from "../cli-context.ts"
import type { CliContext, CliScopes } from "../cli-context.ts"
import { registrationOf } from "../request-builder.ts"
import { actorInput, dispatch } from "./messages.ts"
import { COMMAND_USAGE, verbUsage } from "./usage.ts"

interface ListOptions {
  session?: string
  all: boolean
  offline: boolean
  json: boolean
}

/** `ttt teammate list|rename`. Rename renames the caller only; ID, mailbox, history and bindings stay. */
export function teammateCommand(scopes: CliScopes): Command {
  const teammate = cliCommand("teammate", COMMAND_USAGE.teammate, "list teammates or rename yourself")
  teammate.addCommand(cliCommand("rename", verbUsage(COMMAND_USAGE.teammate, "rename"))
    .argument("<name>")
    .action(async(name: string) => {
      await scopes.caller((ctx) => renameSelf(ctx, name))
    }))
  teammate.addCommand(cliCommand("list", verbUsage(COMMAND_USAGE.teammate, "list"))
    .option("--session <name>")
    .option("--all", "", false)
    .option("--offline", "", false)
    .option("--json", "", false)
    .action(async(options: ListOptions) => {
      if (options.all && options.session !== undefined) throw usageError(COMMAND_USAGE.teammate)
      await scopes.base((ctx) => listTeammates(ctx, options))
    }))
  return teammate
}

async function listTeammates(ctx: CliContext, options: ListOptions): Promise<void> {
  let callerSession: string | undefined
  for (const resolver of ctx.registry.callerResolvers()) {
    const resolved = await resolver(ctx.settings, ctx).catch(() => null)
    if (resolved !== null && resolved.session !== "") {
      callerSession = resolved.session
      break
    }
  }
  const session = options.all
    ? null
    : options.session ?? await pickSession(
      undefined,
      callerSession === undefined ? undefined : { session: callerSession, paneId: "" },
      (await nativeContext(ctx))?.session,
    )
  await list(ctx, session, options)
}

async function list(ctx: CliContext, session: string | null, values: ListOptions): Promise<void> {
  const found = await directoryOf(ctx, session)
  const sessionName = new Map(found.sessions.map((item) => [item.id, item.name]))
  const seated = new Set(found.bindings.map((binding) => binding.teammateId))
  const rows = await Promise.all(
    found.teammates
      .filter((item) => values.offline || seated.has(item.id))
      .map(async(item) => {
        const bindings = found.bindings.filter((binding) => binding.teammateId === item.id)
        const pane = bindings.find((binding) => binding.kind === RuntimeBindingKind.Tmux)
        const windowLabel = pane === undefined
          ? null
          : (await ctx.registry.bindingProvider(pane.kind)?.describe?.(pane.descriptor, ctx).catch(() => null)) ?? null
        return {
          session: sessionName.get(item.sessionId) ?? "",
          name: item.name,
          status: seated.has(item.id) ? "online" : item.left ? "left" : "offline",
          harness: bindings.find((binding) => binding.kind !== RuntimeBindingKind.Tmux)?.kind ?? null,
          window: windowLabel,
        }
      }),
  )
  rows.sort((left, right) => left.session.localeCompare(right.session) || left.name.localeCompare(right.name))
  if (values.json) {
    process.stdout.write(`${JSON.stringify(rows)}\n`)
    return
  }
  if (rows.length === 0) {
    process.stdout.write("no online teammates; ttt teammate list --offline shows offline and left ones\n")
    return
  }
  const table = [
    [...(values.all ? ["SESSION"] : []), "NAME", "STATUS", "HARNESS", "WINDOW"],
    ...rows.map((row) => [...(values.all ? [row.session] : []), row.name, row.status, row.harness ?? "-", row.window ?? "-"]),
  ]
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)))
  process.stdout.write(`${table.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")).join("\n")}\n`)
}

/**
 * The DB rename commits first, then emits `cli.teammate.renamed` so `@ttt/harnesses` and `@ttt/tmux`
 * update titles, window names, and pane stamps independently.
 */
async function renameSelf(ctx: CliContext, name: string): Promise<void> {
  checkName(() => { assertNewName(name, "teammate name") })
  const before = ctx.senderName
  const { outcome, complete } = await dispatch(ctx, "rename", { actor: actorInput(ctx), name }, registrationOf(ctx))
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "rename" }>).data
  const previousName = data.previousName ?? before
  ctx.senderName = data.actor.teammate
  if (!data.changed) {
    process.stdout.write(`already named ${data.actor.teammate}\n`)
    return
  }
  ctx.bus.emit(CliEvent.TeammateRenamed, { actor: data.actor, previousName })
  await ctx.bus.flush()
  process.stdout.write(`renamed ${previousName} to ${data.actor.teammate}; ${previousName} stays reserved for you\n`)
}

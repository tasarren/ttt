import { CliError, TTT_VERSION, assertNewName, checkName, cliCommand, errorMessage, pickSession, projectSession, usageError } from "@ttt/core"
import type { RetainedResultV1 } from "@ttt/core"
import { Tmux, TmuxError, TmuxFailure, createRunner, createSession } from "@ttt/tmux"
import type { Command } from "commander"

import { directoryOf, nativeContext, openApi, placeholder, seatClaim } from "../context.ts"
import type { CliScopes, Context } from "../context.ts"
import { dispatch } from "./messages.ts"
import { verbUsage } from "./usage.ts"

const SESSION_USAGE = `usage: ttt session create [--name NAME] [--tmux [--layout L] [--profile P] [--cwd DIR]]
       ttt session rename [OLD] NEW
       ttt session list`

interface CreateOptions {
  name?: string
  tmux: boolean
  layout?: string
  profile?: string
  cwd?: string
}

/** `ttt session create|rename|list`: board sessions, plus their tmux session when asked. No caller identity needed. */
export function sessionCommand(scopes: CliScopes): Command {
  const session = cliCommand("session", SESSION_USAGE, "create, rename or list sessions")
  session.addCommand(cliCommand("create", verbUsage(SESSION_USAGE, "create"))
    .option("--name <name>")
    .option("--tmux", "", false)
    .option("--layout <layout>")
    .option("--profile <profile>")
    .option("--cwd <dir>")
    .action(async(options: CreateOptions) => {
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

/**
 * Without `--tmux`: the board session only. With it: the tmux session first (`createSession`, which refuses an
 * existing one), then the board binds it; a board failure kills the new tmux session, never a board session.
 */
async function create(ctx: Context, values: CreateOptions): Promise<void> {
  if (!values.tmux && (values.layout ?? values.profile ?? values.cwd) !== undefined) throw usageError(SESSION_USAGE)
  const name = values.name ?? await projectSession()
  checkName(() => { assertNewName(name, "session name") })
  if (!values.tmux) {
    const data = await createBoard(ctx, name)
    process.stdout.write(data.changed ? `created session ${data.session.name}\n` : `session ${data.session.name} exists\n`)
    return
  }
  if (!ctx.tmuxActive) throw new CliError("tmux is disabled (tmux.enabled: false in config, or no tmux on PATH)", 2)
  await ctx.tmux.requireVersion()
  await openApi(ctx)
  await createSession({
    settings: ctx.settings,
    records: ctx.records!,
    register: async(claim) => {
      const { complete } = await dispatch(ctx, "register", { actor: placeholder() }, { actor: claim, targets: [] })
      await complete()
    },
    tmux: ctx.tmux,
    session: name,
    self: undefined,
    binPath: ctx.binPath,
    version: TTT_VERSION,
  }, {
    name,
    ...(values.layout !== undefined ? { layout: values.layout } : {}),
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
  })
  try {
    const pane = (await ctx.tmux.inventory.listAllPanes()).find((item) => item.session === name)
    if (pane === undefined) throw new Error(`tmux session ${name} has no pane`)
    // ponytail: a claim needs a teammate name; session-create only uses its session evidence and creates no teammate.
    const data = await createBoard(ctx, name, await seatClaim(ctx.tmux, pane.pane, name, "session"))
    process.stdout.write(`session ${data.session.name} bound to tmux session ${name}\n`)
  } catch(error) {
    await ctx.tmux.sessions.kill(name).catch(() => undefined)
    throw error instanceof CliError ? error : new CliError(`tmux session ${name} removed: ${errorMessage(error)}`, 1)
  }
}

async function createBoard(ctx: Context, name: string, claim?: Awaited<ReturnType<typeof seatClaim>>): Promise<Extract<RetainedResultV1, { op: "session-create" }>["data"]> {
  const { outcome, complete } = await dispatch(ctx, "session-create", { actor: placeholder(), name }, claim === undefined ? undefined : { actor: claim, targets: [] })
  await complete()
  return (outcome.result as Extract<RetainedResultV1, { op: "session-create" }>).data
}

/**
 * Checks the new tmux name first, commits the board rename (session, session record, layout sources), then
 * renames the bound tmux session by its ID; otherwise the next pane claim would rename the board back.
 */
async function rename(ctx: Context, positionals: string[]): Promise<void> {
  if (positionals.length > 2) throw usageError(SESSION_USAGE)
  const to = positionals.at(-1)!
  checkName(() => { assertNewName(to, "session name") })
  const tmuxOn = ctx.settings.tmux.enabled
  const from = positionals.length === 2 ? positionals[0]! : await pickSession(undefined,
    tmuxOn ? await ctx.tmux.identity.detect(ctx.settings.currentPane).catch(() => undefined) : undefined,
    (await nativeContext(ctx))?.session)
  if (tmuxOn && from !== to && await ctx.tmux.inventory.hasSession(to)) throw new CliError(`tmux session already exists: ${to}`, 1)
  const { outcome, complete } = await dispatch(ctx, "session-rename", { actor: placeholder(), from, to })
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "session-rename" }>).data
  process.stdout.write(data.changed ? `renamed session ${data.previous} to ${data.session.name}\n` : `session already named ${data.session.name}\n`)
  if (data.tmux === null || !tmuxOn) return
  try {
    await new Tmux(ctx.settings.tmux, createRunner({ socketPath: data.tmux.socketPath })).sessions.rename(data.tmux.sessionId, to)
  } catch(error) {
    // A bound tmux server or session that is gone has nothing to rename.
    if (error instanceof TmuxError && (error.code === TmuxFailure.NoServer || error.code === TmuxFailure.NoSession)) return
    throw new CliError(`session renamed, but tmux rename-session failed: ${errorMessage(error)}`, 1)
  }
}

/** `NAME  TEAMMATES  TMUX`: TMUX is `yes` when a live tmux session has the name, else `-` (also with tmux off). */
async function list(ctx: Context): Promise<void> {
  const found = await directoryOf(ctx, null)
  const live = ctx.settings.tmux.enabled ? new Set((await ctx.tmux.inventory.listSessions().catch(() => [])).map((item) => item.name)) : new Set<string>()
  const rows = [["NAME", "TEAMMATES", "TMUX"], ...found.sessions.map((item) => [item.name,
    String(found.teammates.filter((teammate) => teammate.sessionId === item.id).length), live.has(item.name) ? "yes" : "-"])]
  const width = (column: number): number => Math.max(...rows.map((row) => row[column]!.length))
  process.stdout.write(rows.map((row) => `${row[0]!.padEnd(width(0))}  ${row[1]!.padEnd(width(1))}  ${row[2]}`).join("\n") + "\n")
}

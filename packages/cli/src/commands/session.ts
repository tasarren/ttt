import { assertNewName } from "@ttt/board"
import type { DirectoryDataV1, RetainedResultV1 } from "@ttt/board"
import { Tmux, TmuxError, TmuxFailure, createRunner } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { baseContext, closeContext, placeholder, query, seatClaim } from "../context.ts"
import type { Context } from "../context.ts"
import { pickSession, projectSession } from "../session-name.ts"
import { resolveSettings } from "../settings.ts"
import { assertTmuxEnabled, chatSession } from "../tmux-context.ts"
import { TTT_VERSION } from "../version.ts"
import { dispatch } from "./messages.ts"
import { createSession } from "./tmux/setup.ts"

const SESSION_USAGE = `usage: ttt session create [--name NAME] [--tmux [--layout L] [--profile P] [--cwd DIR]]
       ttt session rename [OLD] NEW
       ttt session list`
const CREATE_OPTIONS = { name: { type: "string" }, tmux: { type: "boolean", default: false }, layout: { type: "string" },
  profile: { type: "string" }, cwd: { type: "string" } } as const

/** `ttt session create|rename|list`: board sessions, plus their tmux session when asked. No caller identity needed. */
export async function session(argv: string[], binPath: string): Promise<void> {
  const [verb, ...rest] = argv
  if (verb === undefined || verb === "--help" || verb === "-h" || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return
  }
  const settings = await resolveSettings()
  const tmux = new Tmux(settings.tmux)
  const ctx = baseContext(settings, tmux, binPath)
  try {
    switch (verb) {
      case "create": await create(ctx, rest); break
      case "rename": await rename(ctx, rest); break
      case "list": await list(ctx, rest); break
      default: throw usageError(SESSION_USAGE)
    }
  } finally {
    closeContext(ctx)
  }
}

/**
 * Without `--tmux`: the board session only. With it: the tmux session first (`createSession`, which refuses an
 * existing one), then the board binds it; a board failure kills the new tmux session, never a board session.
 */
async function create(ctx: Context, argv: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, CREATE_OPTIONS)
  if (positionals.length > 0 || !values.tmux && (values.layout ?? values.profile ?? values.cwd) !== undefined) throw usageError(SESSION_USAGE)
  const name = values.name ?? await projectSession()
  try { assertNewName(name, "session name") } catch(error) { throw usageError(error instanceof Error ? error.message : String(error)) }
  if (!values.tmux) {
    const data = await createBoard(ctx, name)
    process.stdout.write(data.changed ? `created session ${data.session.name}\n` : `session ${data.session.name} exists\n`)
    return
  }
  assertTmuxEnabled(ctx.settings)
  await ctx.tmux.requireVersion()
  await createSession({ settings: ctx.settings, tmux: ctx.tmux, session: name, self: undefined, binPath: ctx.binPath, version: TTT_VERSION },
    { name, ...(values.layout !== undefined ? { layout: values.layout } : {}), ...(values.profile !== undefined ? { profile: values.profile } : {}),
      ...(values.cwd !== undefined ? { cwd: values.cwd } : {}) })
  try {
    const pane = (await ctx.tmux.inventory.listAllPanes()).find((item) => item.session === name)
    if (pane === undefined) throw new Error(`tmux session ${name} has no pane`)
    // ponytail: a claim needs a teammate name; session-create only uses its session evidence and creates no teammate.
    const data = await createBoard(ctx, name, await seatClaim(ctx.tmux, pane.pane, name, "session"))
    process.stdout.write(`session ${data.session.name} bound to tmux session ${name}\n`)
  } catch(error) {
    await ctx.tmux.sessions.kill(name).catch(() => undefined)
    throw error instanceof CliError ? error : new CliError(`tmux session ${name} removed: ${error instanceof Error ? error.message : String(error)}`, 1)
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
async function rename(ctx: Context, argv: string[]): Promise<void> {
  const { positionals } = parseCommandArgs(argv, {} as const)
  if (positionals.length < 1 || positionals.length > 2) throw usageError(SESSION_USAGE)
  const to = positionals.at(-1)!
  try { assertNewName(to, "session name") } catch(error) { throw usageError(error instanceof Error ? error.message : String(error)) }
  const tmuxOn = ctx.settings.tmux.enabled
  const from = positionals.length === 2 ? positionals[0]! : await pickSession(undefined,
    tmuxOn ? await ctx.tmux.identity.detect(ctx.settings.currentPane).catch(() => undefined) : undefined,
    await chatSession(ctx.settings, ctx.tmux, ctx.binPath))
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
    throw new CliError(`session renamed, but tmux rename-session failed: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
}

/** `NAME  TEAMMATES  TMUX`: TMUX is `yes` when a live tmux session has the name, else `-` (also with tmux off). */
async function list(ctx: Context, argv: string[]): Promise<void> {
  const { positionals } = parseCommandArgs(argv, {} as const)
  if (positionals.length > 0) throw usageError(SESSION_USAGE)
  const found = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
  const live = ctx.settings.tmux.enabled ? new Set((await ctx.tmux.inventory.listSessions().catch(() => [])).map((item) => item.name)) : new Set<string>()
  const rows = [["NAME", "TEAMMATES", "TMUX"], ...found.sessions.map((item) => [item.name,
    String(found.teammates.filter((teammate) => teammate.sessionId === item.id).length), live.has(item.name) ? "yes" : "-"])]
  const width = (column: number): number => Math.max(...rows.map((row) => row[column]!.length))
  process.stdout.write(rows.map((row) => `${row[0]!.padEnd(width(0))}  ${row[1]!.padEnd(width(1))}  ${row[2]}`).join("\n") + "\n")
}

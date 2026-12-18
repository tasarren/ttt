import { assertNewName, canonicalJson } from "@ttt/board"
import { Tmux } from "@ttt/tmux"
import type { RetainedResultV1 } from "@ttt/board"

import { parseCommandArgs } from "../args.ts"
import { checkName, CliError, errorMessage, usageError } from "../cli-error.ts"
import type { Context, Handler } from "../context.ts"
import { actorInput, dispatch } from "./messages.ts"
import { directoryOf, registrationOf, withBase } from "../context.ts"
import { COMMAND_USAGE } from "./usage.ts"
import { loadClientSettings } from "../daemon/start.ts"
import { pickSession } from "../session-name.ts"
import { callerEnv } from "../settings.ts"
import { chatSession } from "../tmux-context.ts"

const USAGE = COMMAND_USAGE["teammate"] ?? ""
const LIST_OPTIONS = { session: { type: "string" }, all: { type: "boolean", default: false }, offline: { type: "boolean", default: false },
  json: { type: "boolean", default: false } } as const

/** `ttt teammate list|rename`. Rename renames the caller only (DEC-132); ID, mailbox, history and bindings stay. */
export const teammate: Handler = async(argv, ctx) => {
  const [verb, ...rest] = argv
  const { positionals } = parseCommandArgs(rest, {} as const)
  const [name, ...extra] = positionals
  if (verb !== "rename" || name === undefined || extra.length > 0) throw usageError(USAGE)
  await renameSelf(ctx, name)
}

/**
 * `NAME  STATUS  HARNESS  WINDOW` (SESSION first with `--all`) from the receipt-neutral directory. STATUS is `online`
 * (an active binding), `offline` (bindings ended without `ttt leave`) or `left`. HARNESS is the active chat
 * kind, WINDOW the window of a tmux binding whose exact descriptor is live on this server; else `-`, never an error.
 */
export async function listTeammates(argv: string[], binPath: string): Promise<void> {
  const { values, positionals } = parseCommandArgs(argv, LIST_OPTIONS)
  if (positionals.length > 0 || values.all && values.session !== undefined) throw usageError(USAGE)
  // Needs no identity: an owner shell lists too. The default session follows the join/tmux order.
  const client = await loadClientSettings(callerEnv(), binPath)
  const { settings } = client
  return withBase(client, new Tmux(settings.tmux), binPath, async(ctx) => {
    const session = values.all ? null : values.session ?? await pickSession(undefined,
      settings.tmux.enabled ? await ctx.tmux.identity.detect(settings.currentPane).catch(() => undefined) : undefined,
      await chatSession(client, ctx.tmux, binPath))
    await list(ctx, session, values)
  })
}

async function list(ctx: Context, session: string | null, values: { all: boolean; offline: boolean; json: boolean }): Promise<void> {
  const found = await directoryOf(ctx, session)
  const windows = await liveWindows(ctx)
  const sessionName = new Map(found.sessions.map((item) => [item.id, item.name]))
  // Default: online teammates (an active binding); --offline adds offline (binding ended) and left (`ttt leave`) ones.
  const seated = new Set(found.bindings.map((binding) => binding.teammateId))
  const rows = found.teammates.filter((item) => values.offline || seated.has(item.id)).map((item) => {
    const bindings = found.bindings.filter((binding) => binding.teammateId === item.id)
    const pane = bindings.find((binding) => binding.kind === "tmux")
    return { session: sessionName.get(item.sessionId) ?? "", name: item.name,
      status: seated.has(item.id) ? "online" : item.left ? "left" : "offline",
      harness: bindings.find((binding) => binding.kind !== "tmux")?.kind ?? null,
      window: pane === undefined ? null : windows.get(pane.descriptor) ?? null }
  }).sort((a, b) => a.session.localeCompare(b.session) || a.name.localeCompare(b.name))
  if (values.json) { process.stdout.write(`${JSON.stringify(rows)}\n`); return }
  if (rows.length === 0) { process.stdout.write("no online teammates; ttt teammate list --offline shows offline and left ones\n"); return }
  const table = [[...values.all ? ["SESSION"] : [], "NAME", "STATUS", "HARNESS", "WINDOW"],
    ...rows.map((row) => [...values.all ? [row.session] : [], row.name, row.status, row.harness ?? "-", row.window ?? "-"])]
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)))
  process.stdout.write(`${table.map((row) => row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ")).join("\n")}\n`)
}

/** Pane descriptor to window name for every pane in one session on this server; no tmux gives an empty map. */
async function liveWindows(ctx: Context): Promise<Map<string, string>> {
  if (!ctx.settings.tmux.enabled) return new Map()
  const snapshot = await ctx.tmux.inventory.identitySnapshot().catch(() => undefined)
  return new Map((snapshot?.panes ?? []).flatMap((pane) => {
    const [session, ...linked] = pane.memberships
    if (session === undefined || linked.length > 0) return []
    return [[canonicalJson({ version: 1, kind: "tmux", server: snapshot!.server, session: { id: session.id, created: session.created },
      pane: { id: pane.id, windowId: pane.windowId } }), pane.windowName] as const]
  }))
}

/**
 * The DB rename commits first. Under tmux the caller's window follows when it carries the old name,
 * then the pane stamp; a tmux failure after the commit is reported, never rolled back.
 */
async function renameSelf(ctx: Context, name: string): Promise<void> {
  checkName(() => { assertNewName(name, "teammate name") })
  const before = ctx.senderName
  const { outcome, complete } = await dispatch(ctx, "rename", { actor: actorInput(ctx), name }, registrationOf(ctx))
  await complete()
  const data = (outcome.result as Extract<RetainedResultV1, { op: "rename" }>).data
  ctx.senderName = data.actor.teammate
  if (!data.changed) {
    process.stdout.write(`already named ${data.actor.teammate}\n`)
    return
  }
  process.stdout.write(`renamed ${data.previousName ?? before} to ${data.actor.teammate}; ${data.previousName ?? before} stays reserved for you\n`)
  const pane = await livePane(ctx, data.actor.teammateId)
  if (pane === undefined) { process.stdout.write("# no live tmux pane to update\n"); return }
  try {
    // ponytail: a shared window keeps its name unless it carries the old teammate name; per-pane titles would need a stamp-only path.
    const live = await ctx.tmux.inventory.listAllPanes()
    const seat = live.find((item) => item.pane === pane)
    if (seat !== undefined && seat.window === (data.previousName ?? before)) await ctx.tmux.windows.rename(seat.windowId, data.actor.teammate)
    await ctx.tmux.panes.stamp(pane, live, { agent: data.actor.teammate })
  } catch(error) {
    throw new CliError(`rename committed, but the tmux window or stamp update failed: ${errorMessage(error)}`, 1)
  }
}

/**
 * The caller's own pane: the verified seat of a pane caller, or for a joined chat the teammate's active tmux
 * binding when that exact pane is live on this server. No binding or tmux disabled makes no tmux call.
 */
async function livePane(ctx: Context, teammateId: string): Promise<string | undefined> {
  if (ctx.senderPane !== "") return ctx.senderPane
  if (!ctx.settings.tmux.enabled) return undefined
  const found = await directoryOf(ctx, null)
  const binding = found.bindings.find((item) => item.kind === "tmux" && item.teammateId === teammateId)
  if (binding === undefined) return undefined
  const seat = JSON.parse(binding.descriptor) as { pane: { id: string } }
  // Another server or a reused pane ID gives a different descriptor; that is no live pane here.
  const evidence = await ctx.tmux.identity.evidence(seat.pane.id).catch(() => undefined)
  if (evidence === undefined) return undefined
  const here = canonicalJson({ version: 1, kind: "tmux", server: evidence.server,
    session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane })
  return here === binding.descriptor ? seat.pane.id : undefined
}

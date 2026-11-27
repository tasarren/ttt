import { NORMALIZE_HOOK, PROFILES } from "@ttt/tmux"
import type { SetupReport } from "@ttt/tmux"
import { assertName } from "@ttt/board"

import { CliError, usageError } from "../../cli-error.ts"
import { readLayout, saveSessionRecord, withRecords } from "../../client/records.ts"
import { parseLayout } from "../../layout.ts"
import { serializeSessionRecord, sessionRecordData } from "../../session-record.ts"
import type { TmuxVerbContext } from "../../tmux-context.ts"
import { buildLayout, LayoutBuildError } from "./build.ts"
import type { BuildReport } from "./build.ts"

export interface CreateSessionInput {
  name: string
  layout?: string
  profile?: string
  cwd?: string
}

/** The one tmux session-creation flow, used by `tmux restore` and `session create --tmux`. Validates everything before touching tmux. */
export async function createSession(ctx: TmuxVerbContext, input: CreateSessionInput): Promise<void> {
  try {
    assertName(input.name, "session name")
  } catch(error) {
    throw usageError(error instanceof Error ? error.message : String(error))
  }
  const layoutName = input.layout
  const stored = layoutName === undefined ? undefined : await withRecords(ctx.binPath, (call) => readLayout(call, layoutName))
  if (layoutName !== undefined && stored === undefined) throw usageError(`no layout named ${layoutName} (run: ttt tmux layout list)`)
  const layout = stored === undefined ? undefined : parseLayout(stored.data, `layout ${stored.name}`)
  if (layout) {
    for (const window of layout.windows) {
      for (const [index, pane] of window.panes.entries()) {
        if (pane.harness !== undefined && !Object.hasOwn(ctx.settings.harnesses.declared, pane.harness)) {
          throw usageError(`layout ${input.layout}: windows[${window.name}].panes[${index}].harness ${JSON.stringify(pane.harness)} is not a declared harness (${Object.keys(ctx.settings.harnesses.declared).join(", ")})`)
        }
      }
    }
  }
  const profileName = input.profile ?? layout?.profile ?? "agents"
  const profile = PROFILES[profileName]
  if (!profile) throw usageError(`unknown profile ${JSON.stringify(profileName)}; available: ${Object.keys(PROFILES).join(", ")}`)
  if (await ctx.tmux.inventory.hasSession(input.name)) throw new CliError(`tmux session already exists: ${input.name}`)

  const cwd = input.cwd ?? layout?.cwd
  // With a layout, the first window is the layout's first window; without one, tmux's default shell.
  const firstWindow = layout?.windows[0]?.name
  await ctx.tmux.sessions.create({ name: input.name, ...(cwd !== undefined ? { cwd } : {}), ...(firstWindow !== undefined ? { windowName: PLACEHOLDER_WINDOW } : {}) })
  let report: SetupReport
  let built: BuildReport | undefined
  try {
    report = await ctx.tmux.setup.apply(input.name, profile, hookCommand(ctx))
    if (layout) {
      built = await buildLayout(ctx.tmux, input.name, layout, cwd)
      // The placeholder only existed so the session could be created before its real windows.
      const placeholder = await ctx.tmux.windows.find(input.name, PLACEHOLDER_WINDOW)
      if (placeholder) await ctx.tmux.windows.close(placeholder.id)
    }
    const storedRecord = { version: 1 as const, session: input.name, profile: profile.name, hookBin: ctx.binPath,
      ...(input.layout !== undefined ? { layout: input.layout } : {}), createdAt: new Date().toISOString() }
    await withRecords(ctx.binPath, (call) => saveSessionRecord(call, input.name,
      { content: serializeSessionRecord(storedRecord), data: sessionRecordData(storedRecord) }, true))
  } catch(error) {
    // Report what actually happened: the windows opened before the fault and the real cleanup outcome.
    const created = error instanceof LayoutBuildError ? error.created : []
    const objects = created.length === 0 ? "no windows created before the fault" : `created before the fault: ${created.join(", ")}`
    let cleanup: string
    try {
      await ctx.tmux.sessions.kill(input.name)
      cleanup = "removed"
    } catch(cleanupError) {
      cleanup = `cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(`setup of ${input.name} failed (${objects}); session ${cleanup}: ${reason}`)
  }
  process.stdout.write(formatReport(report))
  if (built) process.stdout.write(`layout ${input.layout}: ${built.created.length} window${built.created.length === 1 ? "" : "s"} created${built.skipped.length > 0 ? `, skipped ${built.skipped.join(", ")}` : ""}.\n`)
  process.stdout.write(`attach with: tmux attach -t ${input.name}\n`)
}

/** A session cannot exist without a window; this one is closed once the layout's windows are up. */
const PLACEHOLDER_WINDOW = "ttt-setup"

/** The hook uses the absolute path of this executable: tmux's PATH is whatever the server started with. */
export function hookCommand(ctx: TmuxVerbContext): string {
  // Quote shell arguments, escape literal tmux formats, then quote for tmux's command parser.
  const paths = [process.execPath, ctx.binPath].map((path) => `'${path.replaceAll("'", "'\\''").replaceAll("#", "##")}'`)
  const command = `${paths.join(" ")} tmux _normalize-window #{window_id}`
  return `run-shell ${JSON.stringify(command).replaceAll("$", "\\$")}`
}

export function formatReport(report: SetupReport): string {
  const pinned = report.checks.filter((check) => check.state === "pinned")
  const off = report.checks.filter((check) => check.state === "off")
  const lines = [`ttt: session ${report.session} set up with profile ${report.profile}: ${pinned.length} option${pinned.length === 1 ? "" : "s"} pinned, hook ${NORMALIZE_HOOK} installed.`]
  for (const check of off) lines.push(`  note: ${check.scope} ${check.key} is ${check.found ?? "unset"}, wanted ${check.wanted}: ${check.why}`)
  return `${lines.join("\n")}\n`
}

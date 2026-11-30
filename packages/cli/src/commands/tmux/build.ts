import { isAbsolute, join } from "node:path"

import { SplitDirection } from "@ttt/tmux"
import type { LivePane, Tmux } from "@ttt/tmux"

import type { Layout, LayoutPane, LayoutWindow } from "../../layout.ts"
import { errorMessage } from "../../cli-error.ts"

export interface BuildReport {
  created: string[]
  skipped: string[]
}

/** A build stopped after opening some windows; the caller reports exactly those and the cleanup result. */
export class LayoutBuildError extends Error {
  readonly created: string[]

  constructor(created: string[], window: string, cause: unknown) {
    super(`layout window ${JSON.stringify(window)} failed after creating ${created.length === 0 ? "no windows" : created.join(", ")}: ${errorMessage(cause)}`)
    this.name = "LayoutBuildError"
    this.created = created
  }
}

/**
 * Materializes a layout inside an existing session: every window not already present by name
 * is opened with its first pane's command, split once per extra pane, given the saved layout
 * string, and stamped (`@ttt_agent` where the file says `agent: true` or names one; `@ttt_harness`,
 * `@ttt_command`, `@ttt_title`). Windows that exist are skipped, never duplicated, so a rerun
 * is safe.
 */
export async function buildLayout(tmux: Tmux, session: string, layout: Layout, baseCwd: string | undefined): Promise<BuildReport> {
  const present = new Set((await tmux.inventory.listWindows(session)).map((window) => window.name))
  const report: BuildReport = { created: [], skipped: [] }
  const root = layout.cwd ?? baseCwd
  for (const window of layout.windows) {
    if (present.has(window.name)) {
      report.skipped.push(window.name)
      continue
    }
    const [first] = window.panes
    let opened: Awaited<ReturnType<Tmux["windows"]["open"]>>
    try {
      opened = await tmux.windows.open({ session, name: window.name, ...cwdOf(first, root), ...commandOf(first) })
    } catch(error) {
      throw new LayoutBuildError([...report.created], window.name, error)
    }
    report.created.push(window.name)
    try {
      await finishWindow(tmux, opened, window, root)
    } catch(error) {
      throw new LayoutBuildError([...report.created], window.name, error)
    }
  }
  return report
}

async function finishWindow(tmux: Tmux, opened: Awaited<ReturnType<Tmux["windows"]["open"]>>, window: LayoutWindow, root: string | undefined): Promise<void> {
  const [, ...rest] = window.panes
  const paneIds = [opened.paneId]
  for (const pane of rest) {
    // Split from the pane created last so pane_index runs 1..N in file order; the saved layout
    // string binds cells by that index, so direction does not matter for the final geometry.
    paneIds.push(await tmux.panes.split({ target: paneIds.at(-1)!, direction: SplitDirection.Vertical, ...cwdOf(pane, root), ...commandOf(pane) }))
  }
  if (window.layout !== undefined) await tmux.windows.applyLayout(opened.windowId, window.layout)

  const live: LivePane[] = await tmux.inventory.listAllPanes()
  for (const [index, pane] of window.panes.entries()) {
    await tmux.panes.stamp(paneIds[index]!, live, {
      ...(pane.agent === true ? { agent: window.name } : typeof pane.agent === "string" ? { agent: pane.agent } : {}),
      ...(pane.harness !== undefined ? { harness: pane.harness } : {}),
      ...(pane.command !== null ? { command: pane.command } : {}),
      ...(pane.title !== undefined ? { title: pane.title } : {}),
    })
  }
}

function cwdOf(pane: LayoutPane | undefined, root: string | undefined): { cwd?: string } {
  const own = pane?.cwd
  if (own === undefined) return root !== undefined ? { cwd: root } : {}
  if (isAbsolute(own) || root === undefined) return { cwd: own }
  return { cwd: join(root, own) }
}

function commandOf(pane: LayoutPane | undefined): { command?: string } {
  return pane?.command != null ? { command: pane.command } : {}
}

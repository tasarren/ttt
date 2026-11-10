import { readFile } from "node:fs/promises"

import type { Inventory, LivePane, ServerIdentity, SessionIdentity } from "./inventory.ts"
import type { TmuxRunner } from "./runner.ts"

/** Returns our own ancestor PIDs. Injectable so unit tests never read the real process tree. */
export type AncestorResolver = () => Promise<number[]>

/** Walks `/proc` from our own PID up; missing entries end the chain, never throw. */
export async function procAncestors(): Promise<number[]> {
  const chain: number[] = []
  let pid = process.pid
  for (;;) {
    let stat: string
    try {
      stat = await readFile(`/proc/${pid}/stat`, "utf8")
    } catch {
      return chain
    }
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1])
    if (!Number.isInteger(ppid) || ppid <= 0) return chain
    chain.push(ppid)
    if (ppid === 1) return chain
    pid = ppid
  }
}

export const DetectionSource = {
  PidWalk: "pid-walk",
  PaneEnv: "pane-env",
} as const
export type DetectionSource = (typeof DetectionSource)[keyof typeof DetectionSource]

export interface TmuxContext {
  session: string
  windowName: string
  windowId: string
  paneId: string
  /** Which link of the resolution chain identified us; never the active window. */
  via: DetectionSource
}

/** Exact evidence for one verified seat; a linked pane has several sessions and is refused. */
export interface TmuxBindingEvidence {
  server: ServerIdentity
  session: SessionIdentity
  pane: { id: string; windowId: string }
}

const CONTEXT_FORMAT = "#{session_name}\t#{window_name}\t#{window_id}\t#{pane_id}"

/**
 * Who we are: the session/window/pane this process runs in, resolved without ever
 * trusting the tmux active window (a human switching panes must not reassign identity).
 */
export class Identity {
  private readonly run: TmuxRunner
  private readonly inventory: Inventory
  private readonly ancestors: AncestorResolver

  constructor(run: TmuxRunner, inventory: Inventory, ancestors: AncestorResolver = procAncestors) {
    this.run = run
    this.inventory = inventory
    this.ancestors = ancestors
  }

  /**
   * First our own PID ancestry matched against live panes, then the `$TMUX_PANE` hint,
   * else a hard error naming the explicit override flags. An unattached tmux client
   * resolves bare targets to the *active* window, so the hint is always passed with `-t`.
   */
  async detect(pane: string | undefined): Promise<TmuxContext> {
    const chain: number[] = await this.ancestors().catch(() => [])
    if (chain.length > 0) {
      const live = await this.inventory.listAllPanes().catch(() => [])
      const hits = live.filter((candidate) => chain.includes(candidate.pid))
      if (hits.length > 0) {
        const hit = soleMembership(hits)
        return { session: hit.session, windowName: hit.window, windowId: hit.windowId, paneId: hit.pane, via: DetectionSource.PidWalk }
      }
    }
    if (pane !== undefined) {
      const line = (await this.run(["display-message", "-p", "-t", pane, CONTEXT_FORMAT])).trim()
      const [session, windowName, windowId, paneId] = line.split("\t")
      if (!session || !windowName || !windowId || !paneId) {
        throw new Error(`unexpected tmux context: ${JSON.stringify(line)}`)
      }
      const live = await this.inventory.listAllPanes()
      const hits = live.filter((candidate) => candidate.pane === paneId)
      if (hits.length > 0) {
        const hit = soleMembership(hits)
        return { session: hit.session, windowName: hit.window, windowId: hit.windowId, paneId: hit.pane, via: DetectionSource.PaneEnv }
      }
      return { session, windowName, windowId, paneId, via: DetectionSource.PaneEnv }
    }
    throw new Error("ttt cannot tell which tmux pane you are in (no pane ancestry, no TMUX_PANE); pass --session SESSION --from WINDOW")
  }

  /**
   * The exact seat evidence a durable registration claim carries. This is the only binding entry:
   * it goes through identifyPane, so a pane that moved or changed membership during the read fails.
   */
  async evidence(paneId: string): Promise<TmuxBindingEvidence> {
    const { server, pane } = await this.inventory.identifyPane(paneId)
    const [session] = pane.memberships
    if (pane.memberships.length !== 1 || session === undefined) {
      throw new Error(`ttt refuses to bind: pane ${paneId} is linked into several tmux sessions`)
    }
    return { server, session, pane: { id: pane.id, windowId: pane.windowId } }
  }
}

/**
 * The one pane a set of rows describes. A pane that lives in several sessions (a linked window)
 * is ambiguous: refusing beats using focus, the first row or a readable label.
 */
function soleMembership(hits: LivePane[]): LivePane {
  const panes = new Set(hits.map((hit) => hit.pane))
  const sessions = new Set(hits.map((hit) => hit.session))
  const [onlyPane] = panes
  if (panes.size > 1) {
    throw new Error(`ttt refuses to guess: one process ancestry matches several tmux panes (${[...panes].join(", ")})`)
  }
  if (sessions.size > 1) {
    throw new Error(`ttt refuses to guess: pane ${onlyPane ?? "?"} is linked into several tmux sessions (${[...sessions].join(", ")}); pass --session SESSION --from NAME`)
  }
  const [hit] = hits
  if (hit === undefined) throw new Error("ttt refuses to guess: no tmux pane evidence")
  return hit
}

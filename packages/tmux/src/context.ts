import type { Inventory, LivePane, ServerIdentity, SessionIdentity } from "./inventory.ts"
import type { TmuxRunner } from "./runner.ts"

export const DetectionSource = {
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

  constructor(run: TmuxRunner, inventory: Inventory) {
    this.run = run
    this.inventory = inventory
  }

  /**
   * The `$TMUX_PANE` hint, else a hard error. Never our process ancestry: a harness service started in another
   * pane parents every agent command, so ancestry names the service's pane, not the agent's. An unattached tmux
   * client resolves bare targets to the *active* window, so the hint is always passed with `-t`.
   */
  async detect(pane: string | undefined): Promise<TmuxContext> {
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
    throw new Error("ttt cannot tell which tmux pane you are in (no TMUX_PANE); run ttt join SESSION --name NAME")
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
  const sessions = new Set(hits.map((hit) => hit.session))
  if (sessions.size > 1) {
    throw new Error(`ttt refuses to guess: pane ${hits[0]?.pane ?? "?"} is linked into several tmux sessions (${[...sessions].join(", ")}); name the session: ttt join SESSION --name NAME, or --session SESSION after a tmux verb`)
  }
  const [hit] = hits
  if (hit === undefined) throw new Error("ttt refuses to guess: no tmux pane evidence")
  return hit
}

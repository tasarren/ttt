import type { LivePane } from "./inventory.ts"
import { OptionScope, UserOption } from "./options.ts"
import { PANE_BORDER_FORMAT } from "./profile.ts"
import type { OptionRef, Options } from "./options.ts"
import type { TmuxRunner } from "./runner.ts"

/** Where an agent's messages land: its window and pane. */
export interface AgentSeat {
  windowId: string
  windowName: string
  paneId: string
}

/**
 * One pane truth for notify, capture and typing: the pane stamped `@ttt_agent=NAME` in the
 * session. A window name is never a stand-in for an agent. Pure: tests run on fake arrays.
 */
export function resolveAgent(live: LivePane[], name: string): AgentSeat | undefined {
  const stamped = live.find((pane) => pane.agent === name)
  return stamped && { windowId: stamped.windowId, windowName: stamped.window, paneId: stamped.pane }
}

/**
 * How a `ttt tmux` verb names a pane: `NAME` is that agent's pane, `NAME.N` window NAME's pane with
 * index N (`pane_index`, base-index aware), `%id` a pane id anywhere in the session.
 */
export type PaneAddress =
  | { kind: "agent"; window: string }
  | { kind: "index"; window: string; index: number }
  | { kind: "id"; pane: string }

export function parsePaneAddress(text: string): PaneAddress | undefined {
  if (/^%\d+$/.test(text)) return { kind: "id", pane: text }
  const dotted = /^(?<window>[^.]+)\.(?<index>\d+)$/.exec(text)
  if (dotted?.groups) return { kind: "index", window: dotted.groups["window"]!, index: Number(dotted.groups["index"]) }
  if (text.length > 0 && !text.includes(".")) return { kind: "agent", window: text }
  return undefined
}

/** What ttt stamps on a pane it starts or identifies; each field maps to one `@ttt_*` option. */
export interface PaneStamp {
  /** The agent seated here. */
  agent?: string
  harness?: string
  command?: string
  /** Helper-pane title; never set together with `agent`. */
  title?: string
}

export const SplitDirection = {
  /** New pane below (`split-window -v`). */
  Vertical: "vertical",
  /** New pane to the right (`split-window -h`). */
  Horizontal: "horizontal",
} as const
export type SplitDirection = (typeof SplitDirection)[keyof typeof SplitDirection]

export interface SplitPaneInput {
  /** Window or pane id the new pane splits from. */
  target: string
  direction: SplitDirection
  /** Percentage of the split target the new pane takes (`30` -> 30%). */
  sizePercent?: number
  cwd?: string
  command?: string
}

/** Pane lifecycle. Every verb takes a pane or window id and returns ids. */
export class Panes {
  private readonly run: TmuxRunner
  private readonly options: Options

  constructor(run: TmuxRunner, options: Options) {
    this.run = run
    this.options = options
  }

  /**
   * Stamps ttt's pane options. With `agent`, marks `paneId` as NAME's seat and clears that same
   * name from every other pane in the target pane's session, so one name sits in one pane per
   * session; another session's matching name is a different teammate and is untouched.
   */
  async stamp(paneId: string, live: LivePane[], stamp: PaneStamp): Promise<void> {
    const me = live.find((pane) => pane.pane === paneId)
    const writes: Promise<void>[] = []
    if (stamp.agent !== undefined && me?.agent !== stamp.agent) {
      writes.push(this.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Agent }, stamp.agent))
    }
    if (stamp.harness !== undefined) {
      writes.push(this.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Harness }, stamp.harness))
    }
    if (stamp.command !== undefined) {
      writes.push(this.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Command }, stamp.command))
    }
    if (stamp.title !== undefined) {
      writes.push(this.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Title }, stamp.title))
    }
    if (stamp.agent !== undefined) {
      const sessions = new Set(live.filter((pane) => pane.pane === paneId).map((pane) => pane.session))
      for (const other of live) {
        if (other.pane === paneId || other.agent !== stamp.agent || !sessions.has(other.session)) continue
        writes.push(this.options.unset({ scope: OptionScope.Pane, target: other.pane, key: UserOption.Agent }))
      }
    }
    await Promise.all(writes)
  }

  /**
   * Sets the pane's display label, tied to the command running there now, or clears it with null. Writes only on
   * change. A `#[` becomes `[`, so a chat title cannot inject border styles.
   */
  async label(paneId: string, text: string | null): Promise<void> {
    const shown = await this.run(["display-message", "-p", "-t", paneId, `#{${UserOption.Label}}\t#{pane_current_command}\t#{${UserOption.LabelCommand}}`])
    const [current = "", command = "", stored = ""] = shown.replace(/\n$/, "").split("\t")
    const pane = (key: string): OptionRef => ({ scope: OptionScope.Pane, target: paneId, key })
    if (text === null) {
      if (current !== "") await Promise.all([this.options.unset(pane(UserOption.Label)), this.options.unset(pane(UserOption.LabelCommand))])
      return
    }
    const value = text.replaceAll("#[", "[")
    if (current === value && command === stored) return
    await Promise.all([this.options.set(pane(UserOption.Label), value), this.options.set(pane(UserOption.LabelCommand), command), this.showBorder(paneId)])
  }

  /**
   * A plain `tmux new` session has no ttt border: give this pane the ttt format unless it has its own, and turn the
   * window's border line on when it is off. Other panes and global options stay as they are.
   * ponytail: tmux without pane-scoped `pane-border-format` refuses; the pane then keeps the user's border.
   */
  private async showBorder(paneId: string): Promise<void> {
    const own = await this.options.get({ scope: OptionScope.Pane, target: paneId, key: "pane-border-format" }).catch(() => undefined)
    if (own === undefined) await this.options.set({ scope: OptionScope.Pane, target: paneId, key: "pane-border-format" }, PANE_BORDER_FORMAT).catch(() => undefined)
    const status = await this.options.getEffective({ scope: OptionScope.Window, target: paneId, key: "pane-border-status" }).catch(() => undefined)
    if (status === "off") await this.options.set({ scope: OptionScope.Window, target: paneId, key: "pane-border-status" }, "top").catch(() => undefined)
  }

  async split(input: SplitPaneInput): Promise<string> {
    const args = ["split-window", "-d", "-t", input.target, "-P", "-F", "#{pane_id}"]
    switch (input.direction) {
      case SplitDirection.Vertical:
        args.push("-v")
        break
      case SplitDirection.Horizontal:
        args.push("-h")
        break
    }
    if (input.sizePercent !== undefined) args.push("-l", `${input.sizePercent}%`)
    if (input.cwd !== undefined) args.push("-c", input.cwd)
    if (input.command !== undefined) args.push(input.command)
    const paneId = (await this.run(args)).trim()
    if (!paneId) throw new Error(`tmux split-window returned no pane id for ${input.target}`)
    return paneId
  }

  async kill(paneId: string): Promise<void> {
    await this.run(["kill-pane", "-t", paneId])
  }

  /** Restarts a pane's command; `-k` kills a still-running one first so the verb is idempotent. */
  async respawn(paneId: string, command?: string, cwd?: string): Promise<void> {
    const args = ["respawn-pane", "-k", "-t", paneId]
    if (cwd !== undefined) args.push("-c", cwd)
    if (command !== undefined) args.push(command)
    await this.run(args)
  }

  /** `#{pane_dead}` for one pane; `send-keys` to a dead pane succeeds silently, so callers check first. */
  async isDead(paneId: string): Promise<boolean> {
    return (await this.run(["display-message", "-p", "-t", paneId, "#{pane_dead}"])).trim() === "1"
  }
}

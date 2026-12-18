import { CliEvent, errorMessage, RuntimeBindingKind } from "@ttt/core"
import type { CallerEnv, CliEventMap, CommandContext, TmuxEvidenceV1, TmuxTimingOptions } from "@ttt/core"
import type { EventBus } from "@ttt/events"

import { OptionScope, UserOption } from "../options.ts"
import { createRunner } from "../runner.ts"
import { Tmux } from "../tmux.ts"

type StoredSeatDescriptor = Omit<TmuxEvidenceV1, "version">

const isPaneId = (value: string | undefined): value is string => value !== undefined && /^%\d+$/.test(value)

const writeWarning = (text: string): void => {
  process.stderr.write(`ttt: ${text}\n`)
}

/** `opencode | Senior @ fix labels`; the join stamp `Senior-DDMMYY_HHMM-` is dropped unless nothing follows it. */
export function labelText(harness: string, teammate: string, title: string | undefined): string {
  const escaped = teammate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const stamp = new RegExp(`^${escaped}-\\d{6}_\\d{4}-(?=.)`, "i")
  const shortTitle = title?.trim().replace(stamp, "") ?? ""
  if (shortTitle === "") return `${harness} | ${teammate}`
  return `${harness} | ${teammate} @ ${shortTitle}`
}

/**
 * Self-contained CLI event subscriber for `@ttt/tmux`.
 * Holds one `Tmux` instance and its injected `CallerEnv`, reads its own `$TMUX_PANE`,
 * and checks pane ownership before writing any `@ttt_agent` stamp or label.
 */
export class TmuxCliSubscribers {
  private readonly tmux: Tmux
  private readonly env: CallerEnv
  private readonly timing: TmuxTimingOptions
  private readonly badges: boolean
  private readonly context: CommandContext | undefined

  constructor(
    tmux: Tmux,
    env: CallerEnv,
    options: { timing: TmuxTimingOptions; badges?: boolean; context?: CommandContext },
  ) {
    this.tmux = tmux
    this.env = env
    this.timing = options.timing
    this.badges = options.badges ?? true
    this.context = options.context
  }

  register(bus: EventBus<CliEventMap>): void {
    bus.on(CliEvent.ChatJoined, async({ payload }) => {
      const currentPane = this.env.currentPane
      if (!isPaneId(currentPane) || !payload.replace) return
      // Stamp @ttt_agent ONLY here — never write a pane label, avoiding any race with cli.chat.titled.
      const detected = await this.tmux.identity.detect(currentPane).catch(() => null)
      if (detected === null) return
      if (detected.session.toLowerCase() !== payload.actor.session.toLowerCase()) return
      const allPanes = await this.tmux.inventory.listAllPanes().catch(() => null)
      if (allPanes === null) return
      await this.tmux.panes.stamp(currentPane, allPanes, { agent: payload.actor.teammate }).catch(() => undefined)
    })

    bus.on(CliEvent.ChatTitled, async({ payload }) => {
      // Single owner of pane labeling: verify own pane is unstamped or already owned by this teammate.
      const currentPane = this.env.currentPane
      if (!isPaneId(currentPane)) return
      const currentAgent = await this.tmux.options
        .get({ scope: OptionScope.Pane, target: currentPane, key: UserOption.Agent })
        .catch(() => undefined)
      if (currentAgent !== undefined && payload.teammate !== "" && currentAgent !== payload.teammate) return
      const formattedLabel = payload.teammate === "" ? "" : labelText(payload.kind, payload.teammate, payload.title)
      await this.tmux.panes.label(currentPane, formattedLabel === "" ? null : formattedLabel).catch(() => undefined)
    })

    bus.on(CliEvent.TeammateRenamed, async({ payload }) => {
      const currentPane = this.env.currentPane
      if (!isPaneId(currentPane)) return
      const currentAgent = await this.tmux.options
        .get({ scope: OptionScope.Pane, target: currentPane, key: UserOption.Agent })
        .catch(() => undefined)
      if (currentAgent !== payload.previousName) return
      const allPanes = await this.tmux.inventory.listAllPanes().catch(() => null)
      if (allPanes === null) return
      await this.tmux.panes.stamp(currentPane, allPanes, { agent: payload.actor.teammate }).catch(() => undefined)
      const ownPane = allPanes.find((pane) => pane.pane === currentPane)
      if (ownPane !== undefined && ownPane.window === payload.previousName) {
        await this.tmux.windows.rename(ownPane.windowId, payload.actor.teammate).catch(() => undefined)
      }
    })

    bus.on(CliEvent.TeammateLeft, async({ payload }) => {
      for (const binding of payload.releasedBindings) {
        if (binding.kind !== RuntimeBindingKind.Tmux) continue
        await this.unsetAgentStamp(binding.descriptor, binding.socket)
      }
    })

    bus.on(CliEvent.SessionRenamed, async({ payload }) => {
      for (const binding of payload.bindings) {
        if (binding.kind !== RuntimeBindingKind.Tmux) continue
        const targetTmux = this.tmuxForSocket(binding.socket)
        await targetTmux.sessions.rename(payload.previousName, payload.session.name).catch(() => undefined)
      }
    })

    bus.on(CliEvent.CommandFinished, async({ payload }) => {
      if (this.context?.claimed === true && this.context.senderName !== "" && isPaneId(this.env.currentPane)) {
        const allPanes = await this.tmux.inventory.listAllPanes().catch(() => null)
        if (allPanes !== null) {
          await this.tmux.panes.stamp(this.env.currentPane, allPanes, { agent: this.context.senderName }).catch(() => undefined)
        }
      }
      if (!payload.mutating || !this.badges || payload.directory === undefined || payload.session === "") return
      await this.syncBadges(payload.session, payload.directory).catch(async(error: unknown) => {
        // No tmux session for this board session (chat outside tmux): nothing to badge, nothing to report.
        if (await this.tmux.inventory.hasSession(payload.session).catch(() => false)) {
          writeWarning(`badge sync skipped: ${errorMessage(error)}`)
        }
      })
    })
  }

  private tmuxForSocket(socketPath: string | undefined): Tmux {
    if (socketPath === undefined || socketPath === "") return this.tmux
    return new Tmux(this.timing, createRunner({ socketPath }))
  }

  private async unsetAgentStamp(descriptor: string, socketOverride: string | undefined): Promise<void> {
    let parsedSeat: StoredSeatDescriptor
    try {
      parsedSeat = JSON.parse(descriptor) as StoredSeatDescriptor
    } catch {
      return
    }
    const targetSocket = socketOverride ?? parsedSeat.server.socketPath
    const targetTmux = this.tmuxForSocket(targetSocket)
    await targetTmux.options
      .unset({ scope: OptionScope.Pane, target: parsedSeat.pane.id, key: UserOption.Agent })
      .catch(() => undefined)
  }

  /**
   * Copies unread counters into the `@ttt_unread` window option: a window's badge sums the mailboxes of every agent
   * stamped in it. One `list-windows` and one pane read, writes only what differs, then one status redraw.
   */
  private async syncBadges(
    session: string,
    directory: NonNullable<CliEventMap["cli.command.finished"]["directory"]>,
  ): Promise<void> {
    const [badges, livePanes] = await Promise.all([
      this.tmux.inventory.listBadges(session),
      this.tmux.inventory.listAllPanes(),
    ])
    const unreadByName = new Map<string, number>()
    for (const entry of directory.unread) {
      const teammate = directory.teammates.find((candidate) => candidate.id === entry.teammateId)
      if (teammate !== undefined) unreadByName.set(teammate.name, entry.count)
    }
    const writes: Promise<void>[] = []
    for (const windowEntry of badges) {
      let expectedUnread = 0
      for (const pane of livePanes) {
        if (pane.windowId === windowEntry.id && pane.agent !== undefined) {
          expectedUnread += unreadByName.get(pane.agent) ?? 0
        }
      }
      if (expectedUnread === windowEntry.unread) continue
      const optionRef = { scope: OptionScope.Window, target: windowEntry.id, key: UserOption.Unread } as const
      if (expectedUnread === 0) {
        writes.push(this.tmux.options.unset(optionRef))
      } else {
        writes.push(this.tmux.options.set(optionRef, String(expectedUnread)))
      }
    }
    if (writes.length === 0) return
    await Promise.all(writes)
    await this.tmux.screen.refreshStatus(session)
  }
}

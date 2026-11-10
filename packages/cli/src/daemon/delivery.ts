import { OptionScope, UserOption } from "@ttt/tmux"
import type { Tmux, TmuxBindingEvidence } from "@ttt/tmux"

export const DeliveryKind = { Ready: "ready", Gui: "gui" } as const
export type DeliveryKind = (typeof DeliveryKind)[keyof typeof DeliveryKind]

export interface DeliveryPreparation {
  kind: DeliveryKind
  /** The exact seat this preparation observed; delivery revalidates it before pasting. */
  evidence: TmuxBindingEvidence
}

/** The prepared seat changed, so a paste could land in a different session or window. */
export class DeliveryStaleError extends Error {
  constructor(paneId: string) {
    super(`delivery target ${paneId} changed after preparation`)
    this.name = "DeliveryStaleError"
  }
}

/**
 * Secondary delivery primitives for verified seats. Targets are exact pane ids, never names:
 * preparation re-observes the seat, suppresses a GUI seat, and waits for quiet off the writer;
 * delivery revalidates the same evidence immediately before the paste.
 */
export class Delivery {
  private readonly tmux: Tmux
  private readonly timing: { sampleMs?: number; samples?: number; capMs?: number } | undefined

  constructor(tmux: Tmux, timing?: { sampleMs?: number; samples?: number; capMs?: number }) {
    this.tmux = tmux
    this.timing = timing
  }

  /** Verifies the exact seat, reports a GUI seat instead of pasting, then waits for quiet. */
  async prepare(paneId: string, signal?: AbortSignal): Promise<DeliveryPreparation> {
    signal?.throwIfAborted()
    // identifyPane is the only stable binding entry: ambiguity, absence and a session change all refuse.
    const evidence = await this.tmux.identity.evidence(paneId)
    signal?.throwIfAborted()
    if (await this.isGui(paneId)) return { kind: DeliveryKind.Gui, evidence }
    await this.tmux.screen.waitForQuiet(paneId, this.timing, signal)
    return { kind: DeliveryKind.Ready, evidence }
  }

  /** Revalidates the prepared seat and pastes. A GUI preparation never pastes; a moved seat refuses. */
  async deliver(prepared: DeliveryPreparation, text: string, signal?: AbortSignal): Promise<void> {
    if (prepared.kind === DeliveryKind.Gui) return
    signal?.throwIfAborted()
    const paneId = prepared.evidence.pane.id
    const current = await this.tmux.identity.evidence(paneId)
    if (!sameSeat(prepared.evidence, current)) throw new DeliveryStaleError(paneId)
    await this.tmux.input.sendText(paneId, text, { quiet: false, ...(signal === undefined ? {} : { signal }) })
  }

  /** A pane stamped `@ttt_gui` has no reader on its tty, so a paste would land in the void. */
  private async isGui(paneId: string): Promise<boolean> {
    return await this.tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }) !== undefined
  }
}

/** Same server generation, session object and pane/window; labels are not part of the seat. */
function sameSeat(left: TmuxBindingEvidence, right: TmuxBindingEvidence): boolean {
  return left.server.socketPath === right.server.socketPath
    && left.server.bootId === right.server.bootId
    && left.server.pid === right.server.pid
    && left.server.startTime === right.server.startTime
    && left.session.id === right.session.id
    && left.session.created === right.session.created
    && left.pane.id === right.pane.id
    && left.pane.windowId === right.pane.windowId
}

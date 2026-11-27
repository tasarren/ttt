import type { DeliveryJob, DeliveryResult } from "@ttt/board"
import { Tmux, createRunner } from "@ttt/tmux"
import type { IdentitySnapshot, TmuxOptions } from "@ttt/tmux"
import { seatGone } from "./delivery.ts"
import type { Descriptor } from "./delivery.ts"

export const SWEEP_INTERVAL_MS = 30_000

/**
 * Releases tmux bindings whose pane closed while no mail was due, so `teammate list` and joins stop
 * seeing the seat. One snapshot per server per tick; an unreachable live server releases nothing.
 */
export class ClosedPaneSweep {
  private readonly post: (job: DeliveryJob) => Promise<DeliveryResult>
  private readonly tmux: TmuxOptions
  private readonly intervalMs: number
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()

  constructor(post: (job: DeliveryJob) => Promise<DeliveryResult>, tmux: TmuxOptions, intervalMs = SWEEP_INTERVAL_MS) {
    this.post = post
    this.tmux = tmux
    this.intervalMs = intervalMs
  }

  start(): void {
    this.timer = setInterval(() => {
      this.running = this.running.then(() => this.tick()).catch((error: unknown) => {
        process.stderr.write(`ttt: closed-pane sweep failed: ${error instanceof Error ? error.message : String(error)}\n`)
      })
    }, this.intervalMs)
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }

  private async tick(): Promise<void> {
    const result = await this.post({ op: "seats" })
    if (result.op !== "seats") return
    const servers = new Map<string, { tmux: Tmux; snapshot: Promise<IdentitySnapshot> | undefined }>()
    for (const { name, descriptor } of result.seats) {
      const seat = JSON.parse(descriptor) as Descriptor
      let server = servers.get(seat.server.socketPath)
      if (server === undefined) {
        server = { tmux: new Tmux(this.tmux, createRunner({ socketPath: seat.server.socketPath })), snapshot: undefined }
        servers.set(seat.server.socketPath, server)
      }
      const held = server
      if (!await seatGone(held.tmux, seat, () => held.snapshot ??= held.tmux.inventory.identitySnapshot()).catch(() => false)) continue
      await this.post({ op: "release", descriptor })
      process.stderr.write(`ttt: released ${name}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat\n`)
    }
  }
}

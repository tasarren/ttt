import { errorMessage } from "@ttt/core"
import type { DeliveryJob, DeliveryResult, ModuleRegistry, SeatDescriptor } from "@ttt/core"

import { warn } from "./delivery.ts"

const SWEEP_INTERVAL_MS = 30_000

/**
 * Releases stale runtime bindings by delegating seat liveness checks to `ModuleRegistry.seatProbes()`.
 * Zero direct imports of `@ttt/tmux` or `@ttt/harnesses`.
 */
export class ClosedPaneSweep {
  private readonly post: (job: DeliveryJob) => Promise<DeliveryResult>
  private readonly registry: ModuleRegistry
  private readonly intervalMs: number
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()

  constructor(
    post: (job: DeliveryJob) => Promise<DeliveryResult>,
    registry: ModuleRegistry,
    intervalMs = SWEEP_INTERVAL_MS,
  ) {
    this.post = post
    this.registry = registry
    this.intervalMs = intervalMs
  }

  start(): void {
    if (this.registry.seatProbes().length === 0) return
    this.timer = setInterval(() => {
      this.running = this.running.then(() => this.tick()).catch((error: unknown) => {
        warn(`closed-seat sweep failed: ${errorMessage(error)}`)
      })
    }, this.intervalMs)
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    await this.running
  }

  private async tick(): Promise<void> {
    const probes = this.registry.seatProbes()
    if (probes.length === 0) return
    const result = await this.post({ op: "seats" })
    if (result.op !== "seats") return
    for (const { name, kind, descriptor } of result.seats) {
      const seat: SeatDescriptor = { kind, descriptor }
      let gone = false
      for (const probe of probes) {
        if (await probe(seat).catch(() => false)) {
          gone = true
          break
        }
      }
      if (!gone) continue
      await this.post({ op: "release", kind, descriptor })
      warn(`released ${name}'s closed ${kind} seat; mail waits for its next binding`)
    }
  }
}

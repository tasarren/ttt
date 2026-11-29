import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"

import type { DeliveryJob, DeliveryResult } from "@ttt/board"
import { Tmux, createRunner } from "@ttt/tmux"
import type { IdentitySnapshot, TmuxOptions } from "@ttt/tmux"
import { seatGone } from "./delivery.ts"
import type { Descriptor } from "./delivery.ts"

const exec = promisify(execFile)

export const SWEEP_INTERVAL_MS = 30_000

/**
 * Releases tmux bindings whose pane closed while no mail was due, so `teammate list` and joins stop
 * seeing the seat. One snapshot per server per tick; an unreachable live server releases nothing.
 * agy chats too: agy holds `<agy home>/presence/CHAT.lock` with flock while the chat's process lives and no
 * hook fires on exit, so a lock nobody holds means the chat closed. No lock file releases nothing.
 * ponytail: Linux `flock`; a missing `flock` binary releases nothing.
 */
export class ClosedPaneSweep {
  private readonly post: (job: DeliveryJob) => Promise<DeliveryResult>
  private readonly tmux: TmuxOptions | null
  private readonly presence: string | null
  private readonly intervalMs: number
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()

  /** `tmux` null: tmux delivery is off, so only agy chats are swept; `presence` null: agy chats are not swept. */
  constructor(post: (job: DeliveryJob) => Promise<DeliveryResult>, tmux: TmuxOptions | null, presence: string | null, intervalMs = SWEEP_INTERVAL_MS) {
    this.post = post
    this.tmux = tmux
    this.presence = presence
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
    for (const { name, kind, descriptor } of result.seats) {
      if (kind === "antigravity") {
        if (this.presence === null || !await this.chatClosed(descriptor)) continue
        await this.post({ op: "release", kind, descriptor })
        process.stderr.write(`ttt: released ${name}'s closed agy chat; mail waits for its next join\n`)
        continue
      }
      if (this.tmux === null) continue
      const seat = JSON.parse(descriptor) as Descriptor
      let server = servers.get(seat.server.socketPath)
      if (server === undefined) {
        server = { tmux: new Tmux(this.tmux, createRunner({ socketPath: seat.server.socketPath })), snapshot: undefined }
        servers.set(seat.server.socketPath, server)
      }
      const held = server
      if (!await seatGone(held.tmux, seat, () => held.snapshot ??= held.tmux.inventory.identitySnapshot()).catch(() => false)) continue
      await this.post({ op: "release", kind, descriptor })
      process.stderr.write(`ttt: released ${name}'s closed pane ${seat.pane.id}; mail waits for its next pane or chat\n`)
    }
  }

  /** True when the chat's presence lock exists and `flock -n` takes it, so no agy process holds it. */
  private async chatClosed(chat: string): Promise<boolean> {
    const lock = join(this.presence!, `${chat}.lock`)
    if (/[^A-Za-z0-9_-]/.test(chat) || !existsSync(lock)) return false
    return exec("flock", ["-n", "-x", lock, "true"]).then(() => true, () => false)
  }
}

import { setTimeout as sleep } from "node:timers/promises"

import type { TmuxRunner } from "./runner.ts"

export interface WaitForInput {
  target: string
  pattern: RegExp
  timeoutMs: number
  /** How often the screen is re-read; default 500 ms. */
  pollMs?: number
  /** How many lines of history each poll reads; default 200. */
  lines?: number
  signal?: AbortSignal
}

export const WaitOutcome = {
  Matched: "matched",
  TimedOut: "timed_out",
  Aborted: "aborted",
} as const
export type WaitOutcome = (typeof WaitOutcome)[keyof typeof WaitOutcome]

export interface WaitForResult {
  outcome: WaitOutcome
  /** The matching line when `outcome` is `matched`. */
  line?: string
}

/** How long one quiet sample lasts, how many steady samples open the gate, and the wait cap. */
const QUIET_SAMPLE_MS = 250
const QUIET_SAMPLES = 8
const QUIET_LINES = 60
const QUIET_CAP_MS = 15_000

/** Reading and waiting on what a pane shows, plus client-facing notices. */
export class Screen {
  private readonly run: TmuxRunner

  constructor(run: TmuxRunner) {
    this.run = run
  }

  /**
   * Seat-quiet gate: resolves once the seat's screen stops changing (`samples` steady
   * samples of `sampleMs`) or `capMs` passes. A failed capture never fails the gate — a late
   * paste beats a lost one, and no keystrokes are captured, only screen equality. An aborted
   * `signal` ends the wait with AbortError. Urgent callers skip the gate.
   */
  async waitForQuiet(target: string, timing?: { sampleMs?: number; samples?: number; capMs?: number }, signal?: AbortSignal): Promise<void> {
    const sampleMs = timing?.sampleMs ?? QUIET_SAMPLE_MS
    const samples = timing?.samples ?? QUIET_SAMPLES
    const deadline = Date.now() + (timing?.capMs ?? QUIET_CAP_MS)
    let steady = 0
    let previous: string | undefined
    for (;;) {
      signal?.throwIfAborted()
      const text = await this.capture(target, QUIET_LINES, true).catch(() => undefined)
      if (text !== undefined && text === previous) steady += 1
      else {
        steady = 0
        previous = text
      }
      if (steady >= samples) return
      if (Date.now() >= deadline) return
      await sleep(Math.min(sampleMs, Math.max(0, deadline - Date.now())), undefined, { signal })
    }
  }

  /** Last `lines` lines of the resolved target (a pane id, else a window id
   * which tmux reads as its active pane). `joinWrapped` re-joins lines tmux
   * wrapped at the pane width. */
  async capture(target: string, lines: number, joinWrapped: boolean): Promise<string> {
    const args = ["capture-pane", "-p", "-t", target, "-S", `-${lines}`]
    if (joinWrapped) args.push("-J")
    return this.run(args)
  }

  /** Polls the screen until a line matches; bounded by `timeoutMs` and the optional signal. */
  async waitFor(input: WaitForInput): Promise<WaitForResult> {
    const pollMs = input.pollMs ?? 500
    const lines = input.lines ?? 200
    const deadline = Date.now() + input.timeoutMs
    for (;;) {
      if (input.signal?.aborted) return { outcome: WaitOutcome.Aborted }
      const text = await this.capture(input.target, lines, true)
      // tmux 3.2 `-J` keeps trailing pad spaces up to the pane width; later releases trim them. Only ASCII spaces.
      const line = text.split("\n").map((candidate) => candidate.replace(/ +$/, "")).find((candidate) => input.pattern.test(candidate))
      if (line !== undefined) return { outcome: WaitOutcome.Matched, line }
      if (Date.now() >= deadline) return { outcome: WaitOutcome.TimedOut }
      // An abort just ends the nap early; the loop head reports it.
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal: input.signal }).catch(() => undefined)
    }
  }

  /** Redraws the status line of every client on the session now instead of at the next `status-interval`. */
  async refreshStatus(session: string): Promise<void> {
    for (const client of await this.clients(session)) {
      await this.run(["refresh-client", "-S", "-t", client])
    }
  }

  /** `refresh-client` addresses clients, not sessions; a detached session has none. */
  private async clients(session: string): Promise<string[]> {
    const stdout = await this.run(["list-clients", "-t", session, "-F", "#{client_name}"])
    return stdout.split("\n").filter((line) => line !== "")
  }
}

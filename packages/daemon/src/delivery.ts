import { DELIVERY_RECIPIENT_LIMIT, errorMessage } from "@ttt/core"
import type {
  DaemonEventMap,
  DeliveryAttempt,
  DeliveryHandlerContext,
  DeliveryJob,
  DeliveryResult,
  ModuleRegistry,
  QuietWindow,
  RecheckedAttempt,
} from "@ttt/core"
import type { EventBus } from "@ttt/events"

/** One daemon log line on stderr, prefixed `ttt: `. */
export function warn(text: string): void {
  process.stderr.write(`ttt: ${text}\n`)
}

export interface DeliverySchedulerOptions {
  post: (job: DeliveryJob) => Promise<DeliveryResult>
  registry: ModuleRegistry
  bus: EventBus<DaemonEventMap>
  panes: boolean
  wake: boolean
  window: QuietWindow
}

/**
 * Coordinates active delivery attempts by delegating wake and tmux-paste execution
 * to capability handlers registered in `ModuleRegistry` (zero direct tmux or harness imports).
 */
export class DeliveryScheduler {
  private readonly options: DeliverySchedulerOptions
  private readonly inFlight = new Set<Promise<void>>()
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private polling = false
  private queued = false
  private stopped = false

  constructor(options: DeliverySchedulerOptions) {
    this.options = options
  }

  start(): void {
    void this.options.post({ op: "reset" }).catch(() => undefined).finally(() => {
      if (!this.stopped) this.nudge()
    })
  }

  /** Called when a writer mutation commits or a socket closes so due deliveries claim promptly. */
  nudge(): void {
    if (this.stopped) return
    if (this.polling) {
      this.queued = true
      return
    }
    this.polling = true
    void this.poll().finally(() => {
      this.polling = false
      if (this.queued && !this.stopped) {
        this.queued = false
        this.nudge()
      }
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    this.controller.abort()
    await Promise.allSettled(Array.from(this.inFlight))
  }

  private schedule(atMs: number): void {
    clearTimeout(this.timer)
    if (this.stopped) return
    const delay = Math.max(10, Math.min(atMs - Date.now(), 60_000))
    this.timer = setTimeout(() => {
      this.nudge()
    }, delay)
  }

  private async poll(): Promise<void> {
    try {
      const claim = await this.options.post({
        op: "claim",
        window: this.options.window,
        recipients: DELIVERY_RECIPIENT_LIMIT,
        panes: this.options.panes && this.options.registry.paneDeliveryHandler() !== undefined,
        wake: this.options.wake && this.options.registry.wakeDeliveryHandler() !== undefined,
      })
      if (claim.op !== "claim") return
      for (const attempt of claim.attempts) {
        const task = this.runAttempt(attempt).finally(() => {
          this.inFlight.delete(task)
          if (!this.stopped) this.nudge()
        })
        this.inFlight.add(task)
      }
      if (claim.nextMs !== null) this.schedule(claim.nextMs)
    } catch(error) {
      if (!this.stopped) warn(`delivery claim failed: ${errorMessage(error)}`)
    }
  }

  private async runAttempt(attempt: DeliveryAttempt): Promise<void> {
    const wakeHandler = this.options.wake && attempt.wake !== null ? this.options.registry.wakeDeliveryHandler() : undefined
    const paneHandler = this.options.panes && attempt.descriptor !== null ? this.options.registry.paneDeliveryHandler() : undefined

    const makeCtx = (): DeliveryHandlerContext => ({
      signal: this.controller.signal,
      recheck: async(targetBindingId?: string): Promise<RecheckedAttempt | null> => {
        const res = await this.options.post({
          op: "recheck",
          token: attempt.token,
          bindingId: attempt.bindingId,
          ...(targetBindingId === undefined ? {} : { targetBindingId }),
        })
        return res.op === "recheck" ? res.attempt : null
      },
      finish: async(input): Promise<DeliveryResult> => this.options.post({
        op: "finish",
        token: attempt.token,
        bindingId: attempt.bindingId,
        ...(input.targetBindingId === undefined ? {} : { targetBindingId: input.targetBindingId }),
        accepted: input.accepted,
        rest: input.rest,
        ...(input.read === undefined ? {} : { read: input.read }),
      }),
      release: async(kind, descriptor): Promise<DeliveryResult> => this.options.post({ op: "release", kind, descriptor }),
    })

    if (wakeHandler !== undefined) {
      this.options.bus.emit("daemon.delivery.attempted", {
        token: attempt.token,
        bindingId: attempt.bindingId,
        recipientId: attempt.recipientId,
        recipient: attempt.recipient,
        channel: "wake",
        urgent: attempt.urgent,
        refs: attempt.refs,
      })
      try {
        const res = await wakeHandler(attempt, makeCtx())
        if (res.op === "recheck" && res.attempt === null) return
        if (res.op === "finish" && res.completed > 0) {
          this.options.bus.emit("daemon.delivery.completed", {
            token: attempt.token,
            bindingId: attempt.bindingId,
            recipientId: attempt.recipientId,
            recipient: attempt.recipient,
            channel: "wake",
            accepted: attempt.refs,
            retried: res.retried,
            dropped: res.dropped,
          })
          return
        }
      } catch(error) {
        if (!this.stopped) warn(`wake handler error for ${attempt.recipient}: ${errorMessage(error)}`)
      }
    }

    if (paneHandler !== undefined) {
      this.options.bus.emit("daemon.delivery.attempted", {
        token: attempt.token,
        bindingId: attempt.paneBindingId ?? attempt.bindingId,
        recipientId: attempt.recipientId,
        recipient: attempt.recipient,
        channel: "tmux",
        urgent: attempt.urgent,
        refs: attempt.refs,
      })
      try {
        const res = await paneHandler(attempt, makeCtx())
        if (res.op === "recheck" && res.attempt === null) return
        if (res.op === "finish") {
          this.options.bus.emit("daemon.delivery.completed", {
            token: attempt.token,
            bindingId: attempt.paneBindingId ?? attempt.bindingId,
            recipientId: attempt.recipientId,
            recipient: attempt.recipient,
            channel: res.completed > 0 ? "tmux" : "dropped",
            accepted: res.completed > 0 ? attempt.refs : [],
            retried: res.retried,
            dropped: res.dropped,
          })
          return
        }
      } catch(error) {
        if (!this.stopped) warn(`pane handler error for ${attempt.recipient}: ${errorMessage(error)}`)
      }
    }

    // No handler accepted the attempt; release it for retry or drop.
    const fallback = await this.options.post({
      op: "finish",
      token: attempt.token,
      bindingId: attempt.bindingId,
      accepted: [],
      rest: "drop",
    }).catch(() => undefined)
    if (fallback?.op === "finish") {
      this.options.bus.emit("daemon.delivery.completed", {
        token: attempt.token,
        bindingId: attempt.bindingId,
        recipientId: attempt.recipientId,
        recipient: attempt.recipient,
        channel: "dropped",
        accepted: [],
        retried: fallback.retried,
        dropped: fallback.dropped,
      })
    }
  }
}

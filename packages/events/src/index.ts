export const EventSource = {
  Daemon: "daemon",
  Cli: "cli",
  Board: "board",
  Engine: "engine",
  Tmux: "tmux",
  Harnesses: "harnesses",
} as const
export type EventSource = (typeof EventSource)[keyof typeof EventSource]

/** Base constraint for a typed event map: event name -> JSON-serializable payload. */
export type EventMap = Record<string, unknown>

/** JSON-serializable envelope emitted by `EventBus` and streamed over daemon `subscribe`. */
export interface EventEnvelope<TType extends string = string, TPayload = unknown> {
  readonly type: TType
  readonly timestamp: string
  readonly source: string
  readonly payload: TPayload
}

/** Union of all typed envelopes for a given event map. */
export type AnyEventEnvelope<TMap extends EventMap> = {
  [K in keyof TMap & string]: EventEnvelope<K, TMap[K]>
}[keyof TMap & string]

export type EventHandler<TType extends string = string, TPayload = unknown> = (
  envelope: EventEnvelope<TType, TPayload>,
) => void | Promise<void>

export type WildcardHandler<TMap extends EventMap> = (
  envelope: AnyEventEnvelope<TMap>,
) => void | Promise<void>

export type EventErrorHandler = (error: unknown, envelope: EventEnvelope) => void

export type Unsubscribe = () => void

export interface EventBusOptions {
  source?: string
  now?: () => string
  onError?: EventErrorHandler
}

interface Subscription {
  readonly handler: (envelope: EventEnvelope) => void | Promise<void>
  readonly once: boolean
}

/**
 * Typed in-process event bus with async-safe delivery, per-subscriber error isolation,
 * and `flush()` draining for short-lived CLI processes.
 */
export class EventBus<TMap extends EventMap = EventMap> {
  private readonly defaultSource: string
  private readonly now: () => string
  private readonly onError: EventErrorHandler | undefined
  private readonly listeners = new Map<string, Set<Subscription>>()
  private readonly wildcards = new Set<Subscription>()
  private readonly pending = new Set<Promise<void>>()

  constructor(options: EventBusOptions = {}) {
    this.defaultSource = options.source ?? EventSource.Daemon
    this.now = options.now ?? (() => new Date().toISOString())
    this.onError = options.onError
  }

  on<K extends keyof TMap & string>(type: K, handler: EventHandler<K, TMap[K]>): Unsubscribe {
    return this.addListener(type, handler as (envelope: EventEnvelope) => void | Promise<void>, false)
  }

  once<K extends keyof TMap & string>(type: K, handler: EventHandler<K, TMap[K]>): Unsubscribe {
    return this.addListener(type, handler as (envelope: EventEnvelope) => void | Promise<void>, true)
  }

  onAny(handler: WildcardHandler<TMap>): Unsubscribe {
    const sub: Subscription = {
      handler: handler as (envelope: EventEnvelope) => void | Promise<void>,
      once: false,
    }
    this.wildcards.add(sub)
    return () => {
      this.wildcards.delete(sub)
    }
  }

  off<K extends keyof TMap & string>(type: K, handler: EventHandler<K, TMap[K]>): void {
    const bucket = this.listeners.get(type)
    if (bucket === undefined) return
    const target = handler as (envelope: EventEnvelope) => void | Promise<void>
    for (const sub of bucket) {
      if (sub.handler === target) bucket.delete(sub)
    }
    if (bucket.size === 0) this.listeners.delete(type)
  }

  emit<K extends keyof TMap & string>(type: K, payload: TMap[K], source?: string): EventEnvelope<K, TMap[K]> {
    const envelope: EventEnvelope<K, TMap[K]> = {
      type,
      timestamp: this.now(),
      source: source ?? this.defaultSource,
      payload,
    }
    const bucket = this.listeners.get(type)
    const typed = bucket === undefined ? [] : Array.from(bucket)
    const any = Array.from(this.wildcards)

    for (const sub of typed) {
      if (sub.once && bucket !== undefined) {
        bucket.delete(sub)
        if (bucket.size === 0) this.listeners.delete(type)
      }
      this.invoke(sub, envelope)
    }
    for (const sub of any) {
      this.invoke(sub, envelope)
    }
    return envelope
  }

  /** Await all in-flight async subscribers, including any follow-up emissions they trigger. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all(Array.from(this.pending))
    }
  }

  listenerCount(type?: keyof TMap & string): number {
    if (type !== undefined) return this.listeners.get(type)?.size ?? 0
    let total = this.wildcards.size
    for (const bucket of this.listeners.values()) total += bucket.size
    return total
  }

  clear(): void {
    this.listeners.clear()
    this.wildcards.clear()
  }

  private addListener(
    type: string,
    handler: (envelope: EventEnvelope) => void | Promise<void>,
    once: boolean,
  ): Unsubscribe {
    let bucket = this.listeners.get(type)
    if (bucket === undefined) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    const sub: Subscription = { handler, once }
    bucket.add(sub)
    return () => {
      bucket.delete(sub)
      if (bucket.size === 0) this.listeners.delete(type)
    }
  }

  private invoke(sub: Subscription, envelope: EventEnvelope): void {
    try {
      const result = sub.handler(envelope)
      if (result !== undefined) {
        const tracked = result.then(undefined, (error: unknown) => {
          this.reportError(error, envelope)
        }).finally(() => {
          this.pending.delete(tracked)
        })
        this.pending.add(tracked)
      }
    } catch(error) {
      this.reportError(error, envelope)
    }
  }

  private reportError(error: unknown, envelope: EventEnvelope): void {
    if (this.onError === undefined) return
    try {
      this.onError(error, envelope)
    } catch {
      // Never let a faulty error observer break event dispatch.
    }
  }
}

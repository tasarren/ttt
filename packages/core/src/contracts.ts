import type { EventBus, EventEnvelope, Unsubscribe } from "@ttt/events"

import type { CliEventMap, DaemonEventMap } from "./events.ts"
import type {
  ActorRef,
  CallerEnv,
  ConfigResponse,
  DeliveryAttempt,
  DeliveryResult,
  ObservedResultV1,
  OperationReply,
  QueryV1,
  RecheckedAttempt,
  RecordsRequestV1,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  ResolvedRefsV1,
  RuntimeSettings,
  SavedLayout,
  SavedSessionRecord,
  SeatDescriptor,
  Settings,
  SnapshotRef,
  StatusResponse,
} from "./types.ts"

export const TransportKind = {
  Unix: "unix",
  WebSocket: "ws",
} as const
export type TransportKind = (typeof TransportKind)[keyof typeof TransportKind]

/** Low-level framed transport shared by local Unix socket and remote WebSocket clients. */
export interface ClientTransport {
  readonly kind: TransportKind
  send(frame: string): Promise<void>
  onFrame(handler: (frame: string) => void): Unsubscribe
  onClose(handler: (error?: Error) => void): Unsubscribe
  close(): Promise<void>
}

export interface SubscribeFilter {
  types?: readonly string[]
}

/** Receives each validated body slice of a streamed result, in order. */
export type BodySink = (messageId: string, bytes: Buffer) => void | Promise<void>

/** High-level daemon client contract implemented by `@ttt/daemon-client`. */
export interface DaemonClient {
  status(): Promise<StatusResponse>
  config(): Promise<ConfigResponse>
  stop(instanceId: string): Promise<void>
  execute(request: RequestV1 & { registration?: RegistrationV1 }, sink?: BodySink): Promise<OperationReply>
  query(query: QueryV1, sink?: BodySink): Promise<ObservedResultV1>
  records(request: RecordsRequestV1): Promise<unknown>
  subscribe(
    filter?: SubscribeFilter,
    handler?: (envelope: EventEnvelope) => void | Promise<void>,
  ): Promise<Unsubscribe>
  close(): Promise<void>
}

/** Saved-records client exposed on `CommandContext` so modules never import daemon or board directly. */
export interface RecordsClient {
  readSessionRecord(session: string): Promise<SavedSessionRecord | undefined>
  saveSessionRecord(session: string, input: { content: string; data: string }, force: boolean): Promise<SavedSessionRecord>
  readLayout(name: string): Promise<SavedLayout | undefined>
  saveLayout(name: string, input: { content: string; data: string; sourceSession?: string }, force: boolean): Promise<SavedLayout>
  layoutNames(): Promise<string[]>
}

/** Identity resolved by a module's `callerResolver` hook (e.g. tmux pane or native chat). */
export interface ResolvedCaller {
  session: string
  senderName: string
  via: string
  claim: RegistrationClaimV1 | null
  actor: ActorRef | null
}

/** Shared execution context passed to module-owned CLI commands. */
export interface CommandContext {
  settings: Settings
  snapshot: SnapshotRef | null
  binPath: string
  session: string
  senderName: string
  actor: ActorRef | null
  claim: RegistrationClaimV1 | null
  claimed: boolean
  client: DaemonClient | null
  records: RecordsClient | null
  bus: EventBus<CliEventMap>
  stdout: NodeJS.WritableStream
  stderr: NodeJS.WritableStream
  stdin: NodeJS.ReadableStream
  ensureRegistered?: () => Promise<ActorRef>
  /** Opens the daemon connection behind `client` and `records`; absent when the root offers none. */
  connect?: () => Promise<void>
  adoptClaims?: (resolved: ResolvedRefsV1) => Promise<void>
}

/** Callbacks supplied by the daemon scheduler to a module's delivery handler. */
export interface DeliveryHandlerContext {
  readonly signal?: AbortSignal
  recheck(targetBindingId?: string): Promise<RecheckedAttempt | null>
  finish(input: {
    targetBindingId?: string
    accepted: string[]
    rest: "retry" | "drop"
    read?: boolean
  }): Promise<DeliveryResult>
  release?(kind: "tmux" | "antigravity", descriptor: string): Promise<DeliveryResult>
}

/** Unified binding capability implemented by `@ttt/harnesses` (priority 1) and `@ttt/tmux` (priority 2). */
export interface BindingProvider {
  readonly kind: string
  /** Lower numbers run first when ordering providers (native harnesses = 1, tmux = 2). */
  readonly priority?: number
  deliver?(attempt: DeliveryAttempt, ctx: DeliveryHandlerContext): Promise<DeliveryResult>
  isGone?(descriptor: SeatDescriptor): Promise<boolean>
  describe?(target: string, ctx: CommandContext): Promise<string | null>
  discoverRoute?(settings: Settings, chat: string): Promise<string | null> | string | null
  isScratchTarget?(target: string): boolean
}

export type CallerResolver = (
  env: CallerEnv,
  ctx: CommandContext,
) => Promise<ResolvedCaller | null>

/**
 * Parses one top-level settings section (e.g. `"tmux"`, `"harnesses"`).
 * MUST return strictly JSON-serializable data so `op: "config"` can serialize it without loss.
 */
export type ConfigSectionParser = (raw: unknown, file: string) => unknown

export interface DaemonSubscriberContext {
  readonly bus: EventBus<DaemonEventMap>
  readonly settings: RuntimeSettings
  readonly home: string
}

/** Registration host passed into `TttModule.register` by the daemon or CLI composition root. */
export interface ModuleHost {
  registerBindingProvider(provider: BindingProvider): void
  registerCallerResolver(resolver: CallerResolver): void
  registerConfigParser(section: string, parser: ConfigSectionParser): void
  readonly cliBus?: EventBus<CliEventMap>
  readonly daemonBus?: EventBus<DaemonEventMap>
}

/**
 * Pluggable feature module contract (`@ttt/board`, `@ttt/engine`, `@ttt/tmux`, `@ttt/harnesses`, `@ttt/daemon`).
 * Combines EventBus pub/sub registration with the simplified capability hooks:
 * `bindingProviders`, `callerResolvers`, `configParsers` (plus `commands` on `CliModule` in `@ttt/cli-kit`).
 */
export interface TttModule {
  readonly name: string
  readonly optional?: boolean
  isEnabled?(settings: RuntimeSettings, env?: CallerEnv): boolean | Promise<boolean>
  readonly bindingProviders?: readonly BindingProvider[]
  readonly callerResolver?: CallerResolver
  readonly configParsers?: Readonly<Record<string, ConfigSectionParser>>
  registerCliSubscribers?(bus: EventBus<CliEventMap>, ctx: CommandContext): void
  registerDaemonSubscribers?(bus: EventBus<DaemonEventMap>, ctx: DaemonSubscriberContext): void
  register?(host: ModuleHost): void | Promise<void>
  dispose?(): void | Promise<void>
}

/**
 * Lightweight registry holding active `TttModule` instances and their capability hooks.
 * Never imports `@ttt/tmux` or `@ttt/harnesses`.
 */
export class ModuleRegistry implements ModuleHost {
  private readonly loaded: TttModule[] = []
  private readonly providers: BindingProvider[] = []
  private readonly resolvers: CallerResolver[] = []
  private readonly parsers = new Map<string, ConfigSectionParser>()

  add(mod: TttModule): void {
    this.loaded.push(mod)
    if (mod.bindingProviders !== undefined) {
      for (const provider of mod.bindingProviders) {
        this.registerBindingProvider(provider)
      }
    }
    if (mod.callerResolver !== undefined) this.registerCallerResolver(mod.callerResolver)
    if (mod.configParsers !== undefined) {
      for (const [section, parser] of Object.entries(mod.configParsers)) {
        this.registerConfigParser(section, parser)
      }
    }
  }

  registerBindingProvider(provider: BindingProvider): void {
    this.providers.push(provider)
    this.providers.sort((left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER))
  }

  registerCallerResolver(resolver: CallerResolver): void {
    this.resolvers.push(resolver)
  }

  registerConfigParser(section: string, parser: ConfigSectionParser): void {
    if (this.parsers.has(section)) {
      throw new Error(`duplicate config parser registration: ${section}`)
    }
    this.parsers.set(section, parser)
  }

  modules(): readonly TttModule[] {
    return this.loaded
  }

  bindingProviders(): readonly BindingProvider[] {
    return this.providers
  }

  bindingProvider(kind: string): BindingProvider | undefined {
    return this.providers.find((provider) => provider.kind === kind)
  }

  callerResolvers(): readonly CallerResolver[] {
    return this.resolvers
  }

  configParsers(): ReadonlyMap<string, ConfigSectionParser> {
    return this.parsers
  }

  configParser(section: string): ConfigSectionParser | undefined {
    return this.parsers.get(section)
  }

  isScratchTarget(target: string): boolean {
    return this.providers.some((provider) => provider.isScratchTarget?.(target) === true)
  }

  registerCliSubscribers(bus: EventBus<CliEventMap>, ctx: CommandContext): void {
    for (const mod of this.loaded) {
      mod.registerCliSubscribers?.(bus, ctx)
    }
  }

  registerDaemonSubscribers(bus: EventBus<DaemonEventMap>, ctx: DaemonSubscriberContext): void {
    for (const mod of this.loaded) {
      mod.registerDaemonSubscribers?.(bus, ctx)
    }
  }

  async dispose(): Promise<void> {
    for (const mod of this.loaded) {
      await mod.dispose?.()
    }
  }
}

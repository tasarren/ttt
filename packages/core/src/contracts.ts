import type { Command } from "commander"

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
  windowName: string
  senderPane: string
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
  windowName: string
  senderPane: string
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

/** Runs one command action inside a context the composition root opens and closes around it. */
export type CommandScope<Context extends CommandContext = CommandContext> = (run: (ctx: Context) => Promise<void>) => Promise<void>

/** A CLI command a module exports: its Commander subtree, whose actions run inside the root's scope. */
export interface CommandDef {
  readonly name: string
  build(scope: CommandScope): Command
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

export type PaneDeliveryHandler = (
  attempt: DeliveryAttempt,
  ctx: DeliveryHandlerContext,
) => Promise<DeliveryResult>

export type WakeDeliveryHandler = (
  attempt: DeliveryAttempt,
  ctx: DeliveryHandlerContext,
) => Promise<DeliveryResult>

export type CallerResolver = (
  env: CallerEnv,
  ctx: CommandContext,
) => Promise<ResolvedCaller | null>

export type SeatProbe = (descriptor: SeatDescriptor) => Promise<boolean>

export interface DaemonSubscriberContext {
  readonly bus: EventBus<DaemonEventMap>
  readonly settings: RuntimeSettings
  readonly home: string
}

/** Registration host passed into `TttModule.register` by the daemon or CLI composition root. */
export interface ModuleHost {
  registerCommand(command: CommandDef): void
  registerCallerResolver(resolver: CallerResolver): void
  registerPaneDelivery(handler: PaneDeliveryHandler): void
  registerWakeDelivery(handler: WakeDeliveryHandler): void
  registerSeatProbe(probe: SeatProbe): void
  readonly cliBus?: EventBus<CliEventMap>
  readonly daemonBus?: EventBus<DaemonEventMap>
}

/**
 * Pluggable feature module contract (`@ttt/board`, `@ttt/engine`, `@ttt/tmux`, `@ttt/harnesses`, `@ttt/daemon`).
 * Combines EventBus pub/sub registration with typed optional capability hooks for operations that need
 * return values or AbortSignal coordination.
 */
export interface TttModule {
  readonly name: string
  readonly optional?: boolean
  isEnabled?(settings: RuntimeSettings, env?: CallerEnv): boolean | Promise<boolean>
  readonly commands?: readonly CommandDef[]
  readonly callerResolver?: CallerResolver
  readonly deliveryHandlers?: {
    readonly pane?: PaneDeliveryHandler
    readonly wake?: WakeDeliveryHandler
  }
  readonly seatProbe?: SeatProbe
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
  private readonly commandMap = new Map<string, CommandDef>()
  private readonly resolvers: CallerResolver[] = []
  private paneHandler: PaneDeliveryHandler | undefined
  private wakeHandler: WakeDeliveryHandler | undefined
  private readonly probes: SeatProbe[] = []

  add(mod: TttModule): void {
    this.loaded.push(mod)
    if (mod.commands !== undefined) {
      for (const command of mod.commands) {
        this.registerCommand(command)
      }
    }
    if (mod.callerResolver !== undefined) this.registerCallerResolver(mod.callerResolver)
    if (mod.deliveryHandlers?.pane !== undefined) this.registerPaneDelivery(mod.deliveryHandlers.pane)
    if (mod.deliveryHandlers?.wake !== undefined) this.registerWakeDelivery(mod.deliveryHandlers.wake)
    if (mod.seatProbe !== undefined) this.registerSeatProbe(mod.seatProbe)
  }

  registerCommand(command: CommandDef): void {
    if (this.commandMap.has(command.name)) {
      throw new Error(`duplicate command registration: ${command.name}`)
    }
    this.commandMap.set(command.name, command)
  }

  registerCallerResolver(resolver: CallerResolver): void {
    this.resolvers.push(resolver)
  }

  registerPaneDelivery(handler: PaneDeliveryHandler): void {
    this.paneHandler = handler
  }

  registerWakeDelivery(handler: WakeDeliveryHandler): void {
    this.wakeHandler = handler
  }

  registerSeatProbe(probe: SeatProbe): void {
    this.probes.push(probe)
  }

  modules(): readonly TttModule[] {
    return this.loaded
  }

  command(name: string): CommandDef | undefined {
    return this.commandMap.get(name)
  }

  commands(): readonly CommandDef[] {
    return Array.from(this.commandMap.values())
  }

  callerResolvers(): readonly CallerResolver[] {
    return this.resolvers
  }

  paneDeliveryHandler(): PaneDeliveryHandler | undefined {
    return this.paneHandler
  }

  wakeDeliveryHandler(): WakeDeliveryHandler | undefined {
    return this.wakeHandler
  }

  seatProbes(): readonly SeatProbe[] {
    return this.probes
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

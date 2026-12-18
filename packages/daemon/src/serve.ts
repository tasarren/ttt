import { chmod, lstat, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import type { Server } from "node:net"
import type { Duplex } from "node:stream"
import { join } from "node:path"
import { Worker } from "node:worker_threads"

import { ControlOp, DaemonEvent, ModuleRegistry, RuntimeBindingKind, TTT_VERSION, isErrno } from "@ttt/core"
import type { DaemonEventMap, DeliveryJob, DeliveryResult, RuntimeSettings } from "@ttt/core"
import { EventBus, EventSource } from "@ttt/events"
import {
  API_VERSION,
  CONNECTION_LIMIT,
  CONTROL_TIMEOUT_MS,
  ControlCode,
  DaemonState,
  STOP_TIMEOUT_MS,
  TransportCode,
  UnavailableCode,
  WorkerRole,
  controlProtocol,
} from "./protocol.ts"
import type { ApplicationState, ControlRequest, ControlResponse, DeliveryCommand, WorkerInput } from "./protocol.ts"
import type { LoadedDaemonConfig } from "./config/daemon-config.ts"
import { quietWindow } from "./config/env.ts"
import { DeliveryScheduler } from "./delivery.ts"
import { Dispatcher } from "./dispatch.ts"
import { ClosedPaneSweep } from "./sweep.ts"
import { RemoteWsServer } from "./ws-server.ts"

export type ServeOptions = {
  home: string
  instanceId: string
  config: LoadedDaemonConfig
  workerUrl: URL
  activate: Promise<void>
  onPrepared: () => void
  releaseOwnership: () => void
  registry?: ModuleRegistry
  bus?: EventBus<DaemonEventMap>
  onRemoteListening?: (address: { host: string; port: number; protocol: "ws" | "wss" }) => void
}

type WorkerHandle = {
  worker: Worker
  ready: Promise<ApplicationState>
  exit: Promise<void>
  exited: boolean
  closing: boolean
  closed: boolean
  refused: boolean
}

type DeliveryWaiter = {
  resolve: (result: DeliveryResult) => void
  reject: (error: Error) => void
}

/** Active delivery uses the daemon's one startup settings snapshot (DEC-170). */
function createDeliveryScheduler(
  settings: RuntimeSettings,
  post: (job: DeliveryJob) => Promise<DeliveryResult>,
  registry: ModuleRegistry,
  bus: EventBus<DaemonEventMap>,
): DeliveryScheduler | null {
  const providers = registry.bindingProviders()
  const panes = settings.tmux.enabled !== false && registry.bindingProvider(RuntimeBindingKind.Tmux)?.deliver !== undefined
  const wake = settings.wake.enabled && providers.some(
    (provider) => provider.kind !== RuntimeBindingKind.Tmux && provider.deliver !== undefined,
  )
  if (!panes && !wake) return null
  return new DeliveryScheduler({ post, registry, bus, panes, wake, window: quietWindow() })
}

/**
 * Stateful daemon runtime owning the Unix socket listener, optional WebSocket server,
 * writer/reader worker pool, delivery scheduler, closed-seat sweep, event bus, and module registry.
 */
export class DaemonServer {
  private readonly options: ServeOptions
  private readonly socketPath: string
  private readonly registry: ModuleRegistry
  private readonly bus: EventBus<DaemonEventMap>
  private readonly workers: WorkerHandle[] = []
  private readonly deliveries = new Map<number, DeliveryWaiter>()
  private readonly sockets = new Map<Duplex, Promise<void>>()
  private readonly dispatcher: Dispatcher
  private readonly server: Server
  private readonly stopped: Promise<void>
  private readonly signalHandler: () => void

  private finishStopped!: () => void
  private state: DaemonState = DaemonState.Starting
  private application: ApplicationState = { kind: "unavailable", code: UnavailableCode.Starting }
  private active = false
  private prepared = false
  private stopping = false
  private listening = false
  private failure: Error | null = null
  private nextDeliveryId = 1
  private scheduler: DeliveryScheduler | null = null
  private sweep: ClosedPaneSweep | null = null
  private remoteServer: RemoteWsServer | null = null
  private inode: { ino: number; dev: number } | undefined

  constructor(options: ServeOptions) {
    this.options = options
    this.socketPath = join(options.home, "run", "ttt.sock")
    const pathBytes = Buffer.byteLength(this.socketPath)
    if (pathBytes > 107) {
      throw new Error(`Unix socket path is ${pathBytes} bytes; maximum is 107: ${this.socketPath}`)
    }

    this.registry = options.registry ?? new ModuleRegistry()
    this.bus = options.bus ?? new EventBus<DaemonEventMap>({ source: EventSource.Daemon })
    this.stopped = new Promise<void>((resolve) => { this.finishStopped = resolve })

    this.dispatcher = new Dispatcher({
      instanceId: options.instanceId,
      control: (request) => this.handleControl(request),
      unavailable: () => (this.state === DaemonState.Ready ? null : TransportCode.Unavailable),
      bus: this.bus,
      changed: () => { this.scheduler?.nudge() },
    })

    this.server = createServer((socket) => { this.trackConnection(socket) })
    this.server.on("error", (error) => { this.requestStop(error) })
    this.signalHandler = () => { this.requestStop() }
  }

  private isStopping(): boolean {
    return this.stopping
  }

  private requestStop(error: Error | null = null): void {
    this.failure ??= error
    this.stopping = true
    this.state = DaemonState.Draining
    this.finishStopped()
  }

  private handleControl(request: ControlRequest): ControlResponse {
    if (request.op === ControlOp.Status) {
      return {
        v: 1,
        callId: request.callId,
        kind: "status",
        home: this.options.home,
        instanceId: this.options.instanceId,
        packageVersion: TTT_VERSION,
        configRevision: this.options.config.configRevision,
        control: { min: 1, max: 1 },
        api: { min: API_VERSION, max: API_VERSION },
        state: this.state,
        application: this.application,
      }
    }
    if (request.op === ControlOp.Config) {
      return {
        v: 1,
        callId: request.callId,
        kind: "config",
        home: this.options.home,
        instanceId: this.options.instanceId,
        configRevision: this.options.config.configRevision,
        file: this.options.config.file,
        settings: this.options.config.serialized,
      }
    }
    if (request.instanceId !== this.options.instanceId) {
      return {
        v: 1,
        callId: request.callId,
        kind: "error",
        code: ControlCode.Stale,
        instanceId: this.options.instanceId,
      }
    }
    // Only marks draining; the reply is written before the asynchronous shutdown starts.
    this.requestStop()
    return {
      v: 1,
      callId: request.callId,
      kind: "stop",
      instanceId: this.options.instanceId,
      state: DaemonState.Draining,
    }
  }

  private trackConnection(socket: Duplex): void {
    if (this.stopping || this.sockets.size >= CONNECTION_LIMIT) {
      socket.destroy()
      return
    }
    let resolveClose!: () => void
    this.sockets.set(socket, new Promise<void>((resolve) => { resolveClose = resolve }))
    socket.once("close", () => {
      this.sockets.delete(socket)
      resolveClose()
    })
    this.dispatcher.accept(socket)
  }

  private spawnWorker(role: WorkerRole): WorkerHandle {
    const workerData: WorkerInput = {
      role,
      path: join(this.options.home, "ttt.sqlite"),
      configRevision: this.options.config.configRevision,
    }
    const worker = new Worker(this.options.workerUrl, { workerData })
    let readyDone = false
    let resolveReady!: (value: ApplicationState) => void
    let rejectReady!: (error: Error) => void
    let resolveExit!: () => void
    const ready = new Promise<ApplicationState>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    // A later reader may fail while the earlier reader is still starting; always observe its rejection.
    void ready.catch(() => {})
    const exit = new Promise<void>((resolve) => { resolveExit = resolve })
    const handle: WorkerHandle = {
      worker,
      ready,
      exit,
      exited: false,
      closing: false,
      closed: false,
      refused: false,
    }
    this.workers.push(handle)

    worker.on("message", (raw: unknown) => {
      try {
        const message = controlProtocol.parseWorkerMessage(raw)
        switch (message.kind) {
          case "ready":
            if (readyDone || message.role !== role) throw new Error("unexpected worker ready")
            readyDone = true
            resolveReady({
              kind: "ready",
              incarnation: message.incarnation,
              schemaVersion: message.schemaVersion,
              schemaDigest: message.schemaDigest,
            })
            break
          case "closed":
            if (!handle.closing || handle.closed) throw new Error("unexpected worker close acknowledgment")
            handle.closed = true
            break
          case "done":
            this.dispatcher.done(worker, message)
            break
          case "delivered": {
            const waiter = this.deliveries.get(message.id)
            if (role !== WorkerRole.Writer || waiter === undefined) throw new Error("unexpected delivery result")
            this.deliveries.delete(message.id)
            if (message.error === null) waiter.resolve(message.result as DeliveryResult)
            else waiter.reject(new Error(message.error))
            break
          }
          case "fatal": {
            const expected = Object.values(UnavailableCode).find(
              (code) => code !== UnavailableCode.Starting && code === message.code,
            )
            if (!readyDone && expected !== undefined) {
              readyDone = true
              handle.closing = true
              handle.refused = true
              resolveReady({ kind: "unavailable", code: expected })
              break
            }
            throw new Error(`daemon ${role} worker failed: ${message.code}: ${message.message}`)
          }
        }
      } catch(error) {
        const cause = error instanceof Error ? error : new Error(String(error))
        rejectReady(cause)
        this.requestStop(cause)
      }
    })

    worker.on("error", (error: unknown) => {
      const cause = error instanceof Error ? error : new Error(String(error))
      rejectReady(cause)
      this.requestStop(cause)
    })

    worker.once("exit", (code) => {
      handle.exited = true
      if (role === WorkerRole.Writer) {
        for (const waiter of this.deliveries.values()) waiter.reject(new Error("writer exited"))
      }
      resolveExit()
      if (!readyDone) rejectReady(new Error(`daemon ${role} worker exited before ready (${code})`))
      if (!handle.closing || (!handle.closed && !handle.refused) || code !== 0) {
        this.requestStop(new Error(`daemon ${role} worker exited unexpectedly (${code})`))
      }
    })
    return handle
  }

  private postDelivery(writer: Worker, job: DeliveryJob): Promise<DeliveryResult> {
    return new Promise<DeliveryResult>((resolve, reject) => {
      const id = this.nextDeliveryId++
      this.deliveries.set(id, { resolve, reject })
      const command: DeliveryCommand = {
        kind: "delivery",
        id,
        value: job,
        stamp: { socket: `${this.options.instanceId}:delivery`, live: this.dispatcher.live() },
      }
      writer.postMessage(command)
    })
  }

  private async cleanupSocket(): Promise<void> {
    if (this.inode === undefined) return
    try {
      const current = await lstat(this.socketPath)
      if (!current.isSocket() || current.ino !== this.inode.ino || current.dev !== this.inode.dev) {
        throw new Error("owned socket path changed during shutdown")
      }
      await unlink(this.socketPath)
    } catch(error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
  }

  private async shutdown(): Promise<void> {
    this.stopping = true
    this.state = DaemonState.Draining
    this.bus.emit(DaemonEvent.Stopping, { home: this.options.home, instanceId: this.options.instanceId })
    // Do not run bootstrap finally/release while an unresponsive worker still holds application I/O.
    const watchdog = setTimeout(() => {
      process.stderr.write("daemon shutdown exceeded its deadline\n")
      process.exit(1)
    }, STOP_TIMEOUT_MS)
    watchdog.unref()

    try {
      // Attempts end (aborted, retry recorded) before the writer can close.
      await Promise.all([this.scheduler?.stop(), this.sweep?.stop(), this.remoteServer?.close()])
      const listenerClosed = this.listening
        ? new Promise<void>((resolve, reject) => {
          this.server.close((error) => { if (error) reject(error); else resolve() })
        })
        : Promise.resolve()

      // Admitted mutations commit and their frames are queued before sockets end and workers close.
      await Promise.race([this.dispatcher.close(), ...this.workers.map((handle) => handle.exit)])
      const openConnections = [...this.sockets.entries()]
      for (const [socket] of openConnections) {
        if ("setTimeout" in socket && typeof socket.setTimeout === "function") {
          socket.setTimeout(CONTROL_TIMEOUT_MS, () => { socket.destroy() })
        }
        socket.end()
      }
      for (const handle of this.workers) {
        if (!handle.exited && !handle.closing) {
          handle.closing = true
          handle.worker.postMessage({ kind: "close" })
        }
      }
      await Promise.all([
        ...this.workers.map((handle) => handle.exit),
        ...openConnections.map(([, closed]) => closed),
        listenerClosed,
      ])
      await this.cleanupSocket()
      this.options.releaseOwnership()
    } catch(error) {
      // A thrown cleanup step must not enter bootstrap's release finally with live workers or sockets.
      process.stderr.write(`daemon resource shutdown failed: ${String(error)}\n`)
      process.exit(1)
    } finally {
      clearTimeout(watchdog)
      process.off("SIGTERM", this.signalHandler)
      process.off("SIGINT", this.signalHandler)
    }
  }

  async run(): Promise<void> {
    process.on("SIGTERM", this.signalHandler)
    process.on("SIGINT", this.signalHandler)
    void this.options.activate.then(() => {
      this.active = true
      if (!this.stopping && this.prepared) {
        this.state = this.application.kind === "ready" ? DaemonState.Ready : DaemonState.Unavailable
      }
    }, (error: unknown) => {
      this.requestStop(error instanceof Error ? error : new Error(String(error)))
    })

    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject)
        this.server.listen(this.socketPath, () => {
          this.server.off("error", reject)
          this.listening = true
          resolve()
        })
      })
      this.inode = await lstat(this.socketPath)
      await chmod(this.socketPath, 0o600)
      if (this.isStopping()) return

      const writer = this.spawnWorker(WorkerRole.Writer)
      const ready = await Promise.race([writer.ready, this.stopped.then(() => null)])
      if (ready !== null && !this.isStopping()) {
        this.application = ready
        if (ready.kind === "ready") {
          const readers = [this.spawnWorker(WorkerRole.Reader), this.spawnWorker(WorkerRole.Reader)]
          const readerStates = await Promise.race([
            Promise.all(readers.map((handle) => handle.ready)),
            this.stopped.then(() => null),
          ])
          if (readerStates !== null) {
            for (const readerState of readerStates) {
              if (
                readerState.kind !== "ready"
                || readerState.incarnation !== ready.incarnation
                || readerState.schemaVersion !== ready.schemaVersion
                || readerState.schemaDigest !== ready.schemaDigest
              ) {
                throw new Error("reader metadata differs from writer")
              }
            }
            this.dispatcher.attach(writer.worker, readers.map((handle) => handle.worker))
            const post = (job: DeliveryJob): Promise<DeliveryResult> => this.postDelivery(writer.worker, job)
            this.scheduler = createDeliveryScheduler(this.options.config.settings, post, this.registry, this.bus)
            this.scheduler?.start()
            this.sweep = new ClosedPaneSweep(post, this.registry, undefined, this.bus)
            this.sweep.start()
            this.registry.registerDaemonSubscribers(this.bus, {
              bus: this.bus,
              settings: this.options.config.settings,
              home: this.options.home,
            })
            if (this.options.config.settings.remote?.enabled === true) {
              this.remoteServer = await RemoteWsServer.start({
                settings: this.options.config.settings.remote,
                onConnection: (socket) => { this.trackConnection(socket) },
                maxConnections: CONNECTION_LIMIT,
              })
              this.options.onRemoteListening?.(this.remoteServer.address())
            }
            this.bus.emit(DaemonEvent.Started, {
              home: this.options.home,
              instanceId: this.options.instanceId,
              incarnation: ready.incarnation,
              configRevision: this.options.config.configRevision,
            })
          }
        } else {
          await Promise.race([writer.exit, this.stopped])
        }
        if (!this.isStopping()) {
          this.prepared = true
          this.state = this.active
            ? (this.application.kind === "ready" ? DaemonState.Ready : DaemonState.Unavailable)
            : DaemonState.Starting
          this.options.onPrepared()
        }
      }
      await this.stopped
    } catch(error) {
      this.requestStop(error instanceof Error ? error : new Error(String(error)))
    } finally {
      await this.shutdown()
    }
    if (this.failure !== null) throw this.failure
  }
}

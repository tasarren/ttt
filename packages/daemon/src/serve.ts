import { chmod, lstat, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import type { Duplex } from "node:stream"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { ModuleRegistry, TTT_VERSION, isErrno } from "@ttt/core"
import type { DaemonEventMap, DeliveryJob, DeliveryResult } from "@ttt/core"
import { EventBus, EventSource } from "@ttt/events"
import {
  API_VERSION, CONNECTION_LIMIT, CONTROL_TIMEOUT_MS, STOP_TIMEOUT_MS, ControlCode, DaemonState,
  TransportCode, UnavailableCode, WorkerRole, parseWorkerMessage,
} from "./protocol.ts"
import type { ApplicationState, ControlRequest, ControlResponse, DeliveryCommand, WorkerInput } from "./protocol.ts"
import { quietWindow } from "./settings.ts"
import type { LoadedDaemonConfig, RuntimeSettings } from "./settings.ts"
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
type WorkerHandle = { worker: Worker; ready: Promise<ApplicationState>; exit: Promise<void>; exited: boolean; closing: boolean; closed: boolean; refused: boolean }

/** Active delivery uses the daemon's one startup settings snapshot (DEC-170). */
function deliveryScheduler(
  settings: RuntimeSettings,
  post: (job: DeliveryJob) => Promise<DeliveryResult>,
  registry: ModuleRegistry,
  bus: EventBus<DaemonEventMap>,
): DeliveryScheduler | null {
  const panes = settings.tmux.enabled !== false && registry.paneDeliveryHandler() !== undefined
  const wake = settings.wake.enabled && registry.wakeDeliveryHandler() !== undefined
  if (!panes && !wake) return null
  return new DeliveryScheduler({ post, registry, bus, panes, wake, window: quietWindow() })
}

/** Owns sockets and worker lifetimes; bootstrap's ownership connection outlives every resource here. */
export async function serve(options: ServeOptions): Promise<void> {
  const socketPath = join(options.home, "run", "ttt.sock")
  if (Buffer.byteLength(socketPath) > 107) throw new Error(`Unix socket path is ${Buffer.byteLength(socketPath)} bytes; maximum is 107: ${socketPath}`)
  let state: DaemonState = DaemonState.Starting
  let application: ApplicationState = { kind: "unavailable", code: UnavailableCode.Starting }
  const lifecycle: { active: boolean; prepared: boolean; stopping: boolean; failure: Error | null; listening: boolean } = {
    active: false, prepared: false, stopping: false, failure: null, listening: false,
  }
  // Read through a call: awaits can change it, so control-flow narrowing would be wrong.
  const stopping = (): boolean => lifecycle.stopping
  let finish!: () => void
  const stopped = new Promise<void>((resolve) => { finish = resolve })
  const requestStop = (error: Error | null = null): void => {
    lifecycle.failure ??= error
    lifecycle.stopping = true
    state = DaemonState.Draining
    finish()
  }
  const registry = options.registry ?? new ModuleRegistry()
  const bus = options.bus ?? new EventBus<DaemonEventMap>({ source: EventSource.Daemon })
  const workers: WorkerHandle[] = []
  const deliveries = new Map<number, { resolve: (result: DeliveryResult) => void; reject: (error: Error) => void }>()
  let nextDelivery = 1
  let scheduler: DeliveryScheduler | null = null
  let sweep: ClosedPaneSweep | null = null
  let remoteServer: RemoteWsServer | null = null
  const sockets = new Map<Duplex, Promise<void>>()

  const spawn = (role: WorkerRole): WorkerHandle => {
    const data: WorkerInput = { role, path: join(options.home, "ttt.sqlite"), configRevision: options.config.configRevision }
    const worker = new Worker(options.workerUrl, { workerData: data })
    let readyDone = false
    let resolveReady!: (value: ApplicationState) => void
    let rejectReady!: (error: Error) => void
    let resolveExit!: () => void
    const ready = new Promise<ApplicationState>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    // A later reader may fail while the earlier reader is still starting; always observe its rejection.
    void ready.catch(() => {})
    const exit = new Promise<void>((resolve) => { resolveExit = resolve })
    const handle: WorkerHandle = { worker, ready, exit, exited: false, closing: false, closed: false, refused: false }
    workers.push(handle)
    worker.on("message", (raw: unknown) => {
      try {
        const message = parseWorkerMessage(raw)
        switch (message.kind) {
          case "ready":
            if (readyDone || message.role !== role) throw new Error("unexpected worker ready")
            readyDone = true
            resolveReady({ kind: "ready", incarnation: message.incarnation, schemaVersion: message.schemaVersion, schemaDigest: message.schemaDigest })
            break
          case "closed":
            if (!handle.closing || handle.closed) throw new Error("unexpected worker close acknowledgment")
            handle.closed = true
            break
          case "done":
            dispatcher.done(worker, message)
            break
          case "delivered": {
            const waiter = deliveries.get(message.id)
            if (role !== WorkerRole.Writer || waiter === undefined) throw new Error("unexpected delivery result")
            deliveries.delete(message.id)
            if (message.error === null) waiter.resolve(message.result as DeliveryResult)
            else waiter.reject(new Error(message.error))
            break
          }
          case "fatal": {
            const expected = Object.values(UnavailableCode).find((code) => code !== UnavailableCode.Starting && code === message.code)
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
        requestStop(cause)
      }
    })
    worker.on("error", (error: unknown) => {
      const cause = error instanceof Error ? error : new Error(String(error))
      rejectReady(cause)
      requestStop(cause)
    })
    worker.once("exit", (code) => {
      handle.exited = true
      if (role === WorkerRole.Writer) for (const waiter of deliveries.values()) waiter.reject(new Error("writer exited"))
      resolveExit()
      if (!readyDone) rejectReady(new Error(`daemon ${role} worker exited before ready (${code})`))
      if (!handle.closing || !handle.closed && !handle.refused || code !== 0) requestStop(new Error(`daemon ${role} worker exited unexpectedly (${code})`))
    })
    return handle
  }

  const control = (request: ControlRequest): ControlResponse => {
    if (request.op === "status") {
      return { v: 1, callId: request.callId, kind: "status", home: options.home, instanceId: options.instanceId,
        packageVersion: TTT_VERSION, configRevision: options.config.configRevision, control: { min: 1, max: 1 }, api: { min: API_VERSION, max: API_VERSION }, state, application }
    }
    if (request.op === "config") {
      return { v: 1, callId: request.callId, kind: "config", home: options.home, instanceId: options.instanceId,
        configRevision: options.config.configRevision, file: options.config.file, settings: options.config.serialized }
    }
    if (request.instanceId !== options.instanceId) return { v: 1, callId: request.callId, kind: "error", code: ControlCode.Stale, instanceId: options.instanceId }
    requestStop() // Only marks draining; the reply is written before the asynchronous shutdown starts.
    return { v: 1, callId: request.callId, kind: "stop", instanceId: options.instanceId, state: DaemonState.Draining }
  }
  // Admit application work only after the guardian grant, with a verified store.
  const unavailable = (): TransportCode | null => state === DaemonState.Ready ? null : TransportCode.Unavailable
  const dispatcher = new Dispatcher({ instanceId: options.instanceId, control, unavailable, bus, changed: () => { scheduler?.nudge() } })
  const trackConnection = (socket: Duplex): void => {
    if (lifecycle.stopping || sockets.size >= CONNECTION_LIMIT) { socket.destroy(); return }
    let resolveClose!: () => void
    sockets.set(socket, new Promise<void>((resolve) => { resolveClose = resolve }))
    socket.once("close", () => { sockets.delete(socket); resolveClose() })
    dispatcher.accept(socket)
  }
  const server = createServer(trackConnection)
  let inode: { ino: number; dev: number } | undefined
  server.on("error", (error) => { requestStop(error) })
  const signal = (): void => { requestStop() }
  process.on("SIGTERM", signal)
  process.on("SIGINT", signal)
  void options.activate.then(() => {
    lifecycle.active = true
    if (!lifecycle.stopping && lifecycle.prepared) state = application.kind === "ready" ? DaemonState.Ready : DaemonState.Unavailable
  }, (error: unknown) => { requestStop(error instanceof Error ? error : new Error(String(error))) })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, () => { server.off("error", reject); lifecycle.listening = true; resolve() })
    })
    inode = await lstat(socketPath)
    await chmod(socketPath, 0o600)
    if (lifecycle.stopping) return
    const writer = spawn(WorkerRole.Writer)
    const ready = await Promise.race([writer.ready, stopped.then(() => null)])
    if (ready !== null && !stopping()) {
      application = ready
      if (ready.kind === "ready") {
        const readers = [spawn(WorkerRole.Reader), spawn(WorkerRole.Reader)]
        const states = await Promise.race([Promise.all(readers.map((handle) => handle.ready)), stopped.then(() => null)])
        if (states !== null) {
          for (const reader of states) {
            if (reader.kind !== "ready" || reader.incarnation !== ready.incarnation || reader.schemaVersion !== ready.schemaVersion || reader.schemaDigest !== ready.schemaDigest) throw new Error("reader metadata differs from writer")
          }
          dispatcher.attach(writer.worker, readers.map((handle) => handle.worker))
          const post = (job: DeliveryJob): Promise<DeliveryResult> => new Promise<DeliveryResult>((resolve, reject) => {
            const id = nextDelivery++
            deliveries.set(id, { resolve, reject })
            const command: DeliveryCommand = { kind: "delivery", id, value: job, stamp: { socket: `${options.instanceId}:delivery`, live: dispatcher.live() } }
            writer.worker.postMessage(command)
          })
          scheduler = deliveryScheduler(options.config.settings, post, registry, bus)
          scheduler?.start()
          sweep = new ClosedPaneSweep(post, registry)
          sweep.start()
          registry.registerDaemonSubscribers(bus, { bus, settings: options.config.settings, home: options.home })
          if (options.config.settings.remote?.enabled === true) {
            remoteServer = await RemoteWsServer.start({
              settings: options.config.settings.remote,
              onConnection: trackConnection,
              maxConnections: CONNECTION_LIMIT,
            })
            options.onRemoteListening?.(remoteServer.address())
          }
          bus.emit("daemon.started", {
            home: options.home,
            instanceId: options.instanceId,
            incarnation: ready.incarnation,
            configRevision: options.config.configRevision,
          })
        }
      } else await Promise.race([writer.exit, stopped])
      if (!stopping()) {
        lifecycle.prepared = true
        state = lifecycle.active ? application.kind === "ready" ? DaemonState.Ready : DaemonState.Unavailable : DaemonState.Starting
        options.onPrepared()
      }
    }
    await stopped
  } catch(error) {
    requestStop(error instanceof Error ? error : new Error(String(error)))
  } finally {
    lifecycle.stopping = true
    state = DaemonState.Draining
    bus.emit("daemon.stopping", { home: options.home, instanceId: options.instanceId })
    // Do not run bootstrap finally/release while an unresponsive worker still holds application I/O.
    const watchdog = setTimeout(() => { process.stderr.write("daemon shutdown exceeded its deadline\n"); process.exit(1) }, STOP_TIMEOUT_MS)
    watchdog.unref()
    try {
      // Attempts end (aborted, retry recorded) before the writer can close.
      await Promise.all([scheduler?.stop(), sweep?.stop(), remoteServer?.close()])
      const listenerClosed = lifecycle.listening ? new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve() })
      }) : Promise.resolve()
      // Admitted mutations commit and their frames are queued before sockets end and workers close.
      // Any worker exit ends this wait: its jobs can no longer answer. The watchdog bounds a hung worker.
      await Promise.race([dispatcher.close(), ...workers.map((handle) => handle.exit)])
      const connections = [...sockets.entries()]
      for (const [socket] of connections) {
        if ("setTimeout" in socket && typeof socket.setTimeout === "function") {
          socket.setTimeout(CONTROL_TIMEOUT_MS, () => { socket.destroy() })
        }
        socket.end()
      }
      for (const handle of workers) if (!handle.exited && !handle.closing) {
        handle.closing = true
        handle.worker.postMessage({ kind: "close" })
      }
      await Promise.all([...workers.map((handle) => handle.exit), ...connections.map(([, closed]) => closed), listenerClosed])
      const cleanupSocket = async(): Promise<void> => {
        if (inode === undefined) return
        try {
          const current = await lstat(socketPath)
          if (!current.isSocket() || current.ino !== inode.ino || current.dev !== inode.dev) throw new Error("owned socket path changed during shutdown")
          await unlink(socketPath)
        } catch(error) { if (!isErrno(error, "ENOENT")) throw error }
      }
      await cleanupSocket()
      options.releaseOwnership()
    } catch(error) {
      // A thrown cleanup step must not enter bootstrap's release finally with live workers or sockets.
      process.stderr.write(`daemon resource shutdown failed: ${String(error)}\n`)
      process.exit(1)
    } finally {
      clearTimeout(watchdog)
      process.off("SIGTERM", signal)
      process.off("SIGINT", signal)
    }
  }
  if (lifecycle.failure !== null) throw lifecycle.failure
}

import { chmod, lstat, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import type { Socket } from "node:net"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { isErrno } from "@ttt/board"
import {
  CONNECTION_LIMIT, CONTROL_LIMIT, CONTROL_TIMEOUT_MS, STOP_TIMEOUT_MS, ControlCode, ControlError, DaemonState,
  UnavailableCode, WorkerRole, encodeControlResponse, parseControlRequest, parseWorkerMessage,
} from "../protocol.ts"
import type { ApplicationState, ControlResponse, WorkerInput } from "../protocol.ts"
import { TTT_VERSION } from "../version.ts"

type ServeOptions = {
  home: string; instanceId: string; configRevision: string; workerUrl: URL; activate: Promise<void>
  onPrepared: () => void; releaseOwnership: () => void
}
type WorkerHandle = { worker: Worker; ready: Promise<ApplicationState>; exit: Promise<void>; exited: boolean; closing: boolean; closed: boolean; refused: boolean }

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
  const workers: WorkerHandle[] = []
  const sockets = new Map<Socket, Promise<void>>()

  const spawn = (role: WorkerRole): WorkerHandle => {
    const data: WorkerInput = { role, path: join(options.home, "ttt.sqlite"), configRevision: options.configRevision }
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
      resolveExit()
      if (!readyDone) rejectReady(new Error(`daemon ${role} worker exited before ready (${code})`))
      if (!handle.closing || !handle.closed && !handle.refused || code !== 0) requestStop(new Error(`daemon ${role} worker exited unexpectedly (${code})`))
    })
    return handle
  }

  const reply = (socket: Socket, response: ControlResponse): void => {
    const frame = encodeControlResponse(response)
    socket.end(frame)
  }
  const server = createServer((socket) => {
    if (lifecycle.stopping || sockets.size >= CONNECTION_LIMIT) { socket.destroy(); return }
    let resolveClose!: () => void
    sockets.set(socket, new Promise<void>((resolve) => { resolveClose = resolve }))
    const inputDeadline = setTimeout(() => { socket.destroy() }, CONTROL_TIMEOUT_MS)
    socket.once("close", () => { clearTimeout(inputDeadline); sockets.delete(socket); resolveClose() })
    socket.on("error", () => { socket.destroy() })
    const chunks: Buffer[] = []
    let bytes = 0
    let answered = false
    socket.on("data", (chunk: Buffer) => {
      if (answered) { socket.destroy(); return }
      const newline = chunk.indexOf(10)
      const length = newline < 0 ? chunk.length : newline + 1
      if (bytes + length > CONTROL_LIMIT || newline >= 0 && newline !== chunk.length - 1) { socket.destroy(); return }
      bytes += length
      chunks.push(chunk)
      if (newline < 0) return
      answered = true
      clearTimeout(inputDeadline)
      socket.setTimeout(CONTROL_TIMEOUT_MS, () => { socket.destroy() })
      try {
        const request = parseControlRequest(Buffer.concat(chunks, bytes).subarray(0, bytes - 1))
        if (request.op === "status") {
          reply(socket, { v: 1, callId: request.callId, kind: "status", home: options.home, instanceId: options.instanceId,
            packageVersion: TTT_VERSION, configRevision: options.configRevision, control: { min: 1, max: 1 }, api: { min: 1, max: 1 }, state, application })
        } else if (request.instanceId !== options.instanceId) {
          reply(socket, { v: 1, callId: request.callId, kind: "error", code: ControlCode.Stale, instanceId: options.instanceId })
        } else {
          reply(socket, { v: 1, callId: request.callId, kind: "stop", instanceId: options.instanceId, state: DaemonState.Draining })
          requestStop()
        }
      } catch(error) {
        const refusal = error instanceof ControlError ? error : new ControlError(ControlCode.Internal)
        try { reply(socket, { v: 1, callId: refusal.callId, kind: "error", code: refusal.code, instanceId: options.instanceId }) }
        catch { socket.destroy() }
      }
    })
  })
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
        if (states !== null) for (const reader of states) {
          if (reader.kind !== "ready" || reader.incarnation !== ready.incarnation || reader.schemaVersion !== ready.schemaVersion || reader.schemaDigest !== ready.schemaDigest) throw new Error("reader metadata differs from writer")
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
    // Do not run bootstrap finally/release while an unresponsive worker still holds application I/O.
    const watchdog = setTimeout(() => { process.stderr.write("daemon shutdown exceeded its deadline\n"); process.exit(1) }, STOP_TIMEOUT_MS)
    watchdog.unref()
    try {
      const listenerClosed = lifecycle.listening ? new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error) reject(error); else resolve() })
      }) : Promise.resolve()
      const connections = [...sockets.entries()]
      for (const [socket] of connections) {
        socket.setTimeout(CONTROL_TIMEOUT_MS, () => { socket.destroy() })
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

import { randomUUID } from "node:crypto"
import { createConnection } from "node:net"
import type { Socket } from "node:net"

import WebSocket from "ws"
import type { RawData } from "ws"

import { CliError, TransportKind } from "@ttt/core"
import type { ClientTransport } from "@ttt/core"
import type { Unsubscribe } from "@ttt/events"

const MAX_FRAME_BYTES = 16 * 1024 * 1024
const CONNECT_TIMEOUT_MS = 5_000

export type UnixTransportOptions = {
  kind: "unix"
  socketPath: string
  timeoutMs?: number
}

export type WsAuthMode = "header" | "frame"

export type WsTransportOptions = {
  kind: "ws"
  url: string
  token?: string
  /** `"header"` sends `Authorization: Bearer <token>` on upgrade (default); `"frame"` sends an auth first-frame. */
  authMode?: WsAuthMode
  timeoutMs?: number
  rejectUnauthorized?: boolean
}

export type TransportOptions = UnixTransportOptions | WsTransportOptions

abstract class BaseTransport implements ClientTransport {
  abstract readonly kind: typeof TransportKind.Unix | typeof TransportKind.WebSocket
  protected readonly frameHandlers = new Set<(frame: string) => void>()
  protected readonly closeHandlers = new Set<(error?: Error) => void>()
  protected closed = false

  abstract send(frame: string): Promise<void>
  protected abstract dispose(hard: boolean): void

  onFrame(handler: (frame: string) => void): Unsubscribe {
    this.frameHandlers.add(handler)
    return () => {
      this.frameHandlers.delete(handler)
    }
  }

  onClose(handler: (error?: Error) => void): Unsubscribe {
    this.closeHandlers.add(handler)
    return () => {
      this.closeHandlers.delete(handler)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.dispose(false)
    this.finish()
  }

  protected emitFrame(frame: string): void {
    for (const handler of Array.from(this.frameHandlers)) handler(frame)
  }

  protected fail(error: Error): void {
    if (this.closed) return
    this.closed = true
    this.dispose(true)
    for (const handler of Array.from(this.closeHandlers)) handler(error)
    this.closeHandlers.clear()
    this.frameHandlers.clear()
  }

  protected finish(): void {
    if (this.closed && this.closeHandlers.size === 0) return
    this.closed = true
    for (const handler of Array.from(this.closeHandlers)) handler()
    this.closeHandlers.clear()
    this.frameHandlers.clear()
  }
}

/** Line-delimited JSON transport over a local Unix domain socket. */
export class UnixSocketTransport extends BaseTransport {
  readonly kind = TransportKind.Unix
  private readonly socket: Socket
  private buffer: Buffer = Buffer.alloc(0)

  private constructor(socket: Socket) {
    super()
    this.socket = socket
    socket.on("data", (chunk: Buffer) => {
      if (this.buffer.length + chunk.length > MAX_FRAME_BYTES) {
        this.fail(new CliError("daemon frame exceeds client buffer limit", 4))
        return
      }
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      let newline = this.buffer.indexOf(10)
      while (newline >= 0) {
        const line = this.buffer.subarray(0, newline).toString("utf8")
        this.buffer = this.buffer.subarray(newline + 1)
        this.emitFrame(line)
        newline = this.buffer.indexOf(10)
      }
    })
    socket.on("error", (error: Error) => {
      this.fail(error)
    })
    socket.once("close", () => {
      this.finish()
    })
  }

  static connect(options: UnixTransportOptions): Promise<UnixSocketTransport> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(options.socketPath)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new CliError("daemon socket connect timed out", 4))
      }, options.timeoutMs ?? CONNECT_TIMEOUT_MS)
      socket.once("connect", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(new UnixSocketTransport(socket))
      })
      socket.once("error", (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  send(frame: string): Promise<void> {
    if (this.closed) return Promise.reject(new CliError("transport is closed", 4))
    return new Promise((resolve, reject) => {
      this.socket.write(frame.endsWith("\n") ? frame : `${frame}\n`, (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  protected dispose(): void {
    this.socket.destroy()
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data
  if (Buffer.isBuffer(data)) return data.toString("utf8")
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8")
  return Buffer.from(data).toString("utf8")
}

/**
 * Remote WebSocket (`ws://` / `wss://`) transport supporting both
 * `Authorization: Bearer <token>` on upgrade and first-frame `{ op: "auth", token }` fallback.
 */
export class WebSocketTransport extends BaseTransport {
  readonly kind = TransportKind.WebSocket
  private readonly ws: WebSocket

  private constructor(ws: WebSocket) {
    super()
    this.ws = ws
    ws.on("message", (data: RawData) => {
      const text = rawDataToString(data).replace(/\n$/, "")
      this.emitFrame(text)
    })
    ws.on("error", (error: Error) => {
      this.fail(error)
    })
    ws.once("close", (code: number, reason: Buffer) => {
      const detail = reason.toString("utf8")
      if (code === 4401) {
        this.fail(new CliError(detail || "unauthorized remote WebSocket connection", 4))
        return
      }
      this.finish()
    })
  }

  static connect(options: WsTransportOptions): Promise<WebSocketTransport> {
    const authMode: WsAuthMode = options.authMode ?? "header"
    const timeoutMs = options.timeoutMs ?? CONNECT_TIMEOUT_MS
    const headers: Record<string, string> = {}
    if (authMode === "header" && options.token !== undefined && options.token !== "") {
      headers["Authorization"] = `Bearer ${options.token}`
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(options.url, {
        headers,
        handshakeTimeout: timeoutMs,
        ...(options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized }),
      })
      let settled = false
      const done = (error?: Error, transport?: WebSocketTransport): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) {
          ws.terminate()
          reject(error)
        } else if (transport) {
          resolve(transport)
        }
      }
      const timer = setTimeout(() => {
        done(new CliError("remote WebSocket connect timed out", 4))
      }, timeoutMs)

      ws.once("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0
        if (status === 401 || status === 403) {
          done(new CliError(`remote WebSocket unauthorized (HTTP ${status})`, 4))
        } else {
          done(new CliError(`remote WebSocket upgrade rejected (HTTP ${status})`, 4))
        }
      })

      ws.once("error", (error: Error) => {
        done(error)
      })

      ws.once("open", () => {
        if (authMode !== "frame") {
          done(undefined, new WebSocketTransport(ws))
          return
        }
        const callId = randomUUID()
        const onAuthMessage = (data: RawData): void => {
          ws.off("message", onAuthMessage)
          ws.off("close", onAuthClose)
          try {
            const parsed = JSON.parse(rawDataToString(data)) as Record<string, unknown>
            if (parsed["kind"] === "auth" && parsed["ok"] === true && parsed["callId"] === callId) {
              done(undefined, new WebSocketTransport(ws))
              return
            }
            const code = typeof parsed["code"] === "string" ? parsed["code"] : "UNAUTHORIZED"
            done(new CliError(`remote WebSocket auth refused: ${code}`, 4))
          } catch {
            done(new CliError("invalid remote WebSocket auth response", 4))
          }
        }
        const onAuthClose = (code: number): void => {
          ws.off("message", onAuthMessage)
          done(new CliError(`remote WebSocket closed during auth (${code})`, 4))
        }
        ws.once("message", onAuthMessage)
        ws.once("close", onAuthClose)
        ws.send(JSON.stringify({ v: 1, callId, op: "auth", token: options.token ?? "" }))
      })
    })
  }

  send(frame: string): Promise<void> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CliError("WebSocket transport is closed", 4))
    }
    return new Promise((resolve, reject) => {
      this.ws.send(frame.replace(/\n$/, ""), (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  protected dispose(hard: boolean): void {
    if (hard) {
      this.ws.terminate()
    } else if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000)
    }
  }
}

export function createTransport(options: TransportOptions): Promise<ClientTransport> {
  return options.kind === "unix"
    ? UnixSocketTransport.connect(options)
    : WebSocketTransport.connect(options)
}

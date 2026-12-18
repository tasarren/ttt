import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import type { IncomingMessage, Server as HttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import type { Server as HttpsServer } from "node:https"
import type { AddressInfo } from "node:net"
import { Duplex } from "node:stream"

import { WebSocketServer } from "ws"
import type WebSocket from "ws"
import type { RawData } from "ws"

import { CliError, TransportCode } from "@ttt/core"
import type { RemoteSettings } from "@ttt/core"

import { isUuid } from "./protocol.ts"

const AUTH_TIMEOUT_MS = 5_000

function tokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(actual, "utf8")
  return a.length === b.length && timingSafeEqual(a, b)
}

function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function decodeWsFrame(data: RawData): string {
  if (typeof data === "string") return data
  const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  return buf.toString("utf8")
}

/**
 * Adapts an authenticated `ws.WebSocket` to a `Duplex` stream carrying LF-delimited frames
 * so `Dispatcher` handles Unix sockets and remote WebSockets identically.
 */
class WsSocketAdapter extends Duplex {
  private readonly ws: WebSocket
  private writeBuf = ""

  constructor(ws: WebSocket) {
    super()
    this.ws = ws
    ws.on("message", (data: RawData) => {
      const text = decodeWsFrame(data).replace(/\n$/, "")
      this.push(Buffer.from(`${text}\n`, "utf8"))
    })
    ws.on("error", (error: Error) => {
      this.destroy(error)
    })
    ws.once("close", () => {
      this.push(null)
      if (!this.destroyed) this.destroy()
    })
  }

  override _read(): void {
    // WebSocket messages push on arrival; backpressure is handled by Dispatcher flow().
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.ws.readyState !== this.ws.OPEN) {
      callback(new Error("WebSocket is not open"))
      return
    }
    this.writeBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    const lines = this.writeBuf.split("\n")
    this.writeBuf = lines.pop() ?? ""
    const frames = lines.filter((line) => line.length > 0)
    if (frames.length === 0) {
      callback()
      return
    }
    let remaining = frames.length
    let failed = false
    for (const frame of frames) {
      this.ws.send(frame, (error) => {
        if (failed) return
        if (error) {
          failed = true
          callback(error)
          return
        }
        remaining--
        if (remaining === 0) callback()
      })
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
      this.ws.close(1000)
    }
    callback()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
      this.ws.terminate()
    }
    callback(error)
  }
}

export interface RemoteWsServerOptions {
  settings: RemoteSettings
  onConnection: (socket: Duplex) => void
  maxConnections: number
}

/**
 * Optional remote WebSocket listener (disabled by default).
 * Supports `Authorization: Bearer <token>` on HTTP upgrade AND first-frame `{ v: 1, callId, op: "auth", token }`
 * fallback for WHATWG browser WebSockets. Supports optional native TLS (`cert`/`key`) or plain HTTP behind Traefik/Nginx.
 */
export class RemoteWsServer {
  private readonly server: HttpServer | HttpsServer
  private readonly wss: WebSocketServer
  private readonly token: string
  private readonly onConnection: (socket: Duplex) => void
  private readonly maxConnections: number
  private readonly active = new Set<WebSocket>()

  private constructor(
    server: HttpServer | HttpsServer,
    wss: WebSocketServer,
    token: string,
    onConnection: (socket: Duplex) => void,
    maxConnections: number,
  ) {
    this.server = server
    this.wss = wss
    this.token = token
    this.onConnection = onConnection
    this.maxConnections = maxConnections

    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (this.active.size >= this.maxConnections) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n")
        socket.destroy()
        return
      }
      const authHeader = req.headers.authorization
      if (authHeader !== undefined) {
        const provided = bearerToken(authHeader)
        if (provided === null || !tokenMatches(this.token, provided)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n")
          socket.destroy()
          return
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.acceptAuthenticated(ws)
        })
        return
      }
      // No Authorization header: allow upgrade for WHATWG clients, then require first-frame auth.
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.awaitFrameAuth(ws)
      })
    })
  }

  static async start(options: RemoteWsServerOptions): Promise<RemoteWsServer> {
    const token = options.settings.token?.trim()
    if (!token) {
      throw new CliError("remote WebSocket listener requires a non-empty remote.token", 2)
    }
    const server: HttpServer | HttpsServer = options.settings.tls === undefined
      ? createHttpServer((_req, res) => {
        res.writeHead(426, { "Content-Type": "text/plain" })
        res.end("Upgrade Required")
      })
      : createHttpsServer(
        {
          cert: readFileSync(options.settings.tls.cert),
          key: readFileSync(options.settings.tls.key),
        },
        (_req, res) => {
          res.writeHead(426, { "Content-Type": "text/plain" })
          res.end("Upgrade Required")
        },
      )
    const wss = new WebSocketServer({ noServer: true })
    const instance = new RemoteWsServer(server, wss, token, options.onConnection, options.maxConnections)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(options.settings.port, options.settings.host, () => {
        server.off("error", reject)
        resolve()
      })
    })
    return instance
  }

  address(): { host: string; port: number; protocol: "ws" | "wss" } {
    const info = this.server.address() as AddressInfo
    const isTls = "setSecureContext" in this.server
    return {
      host: info.address,
      port: info.port,
      protocol: isTls ? "wss" : "ws",
    }
  }

  async close(): Promise<void> {
    for (const ws of Array.from(this.active)) {
      ws.close(1001, "daemon stopping")
    }
    this.active.clear()
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => {
          resolve()
        })
      })
    })
  }

  private acceptAuthenticated(ws: WebSocket): void {
    this.active.add(ws)
    ws.once("close", () => {
      this.active.delete(ws)
    })
    this.onConnection(new WsSocketAdapter(ws))
  }

  private awaitFrameAuth(ws: WebSocket): void {
    this.active.add(ws)
    const cleanup = (): void => {
      clearTimeout(timer)
      ws.off("message", onFirstMessage)
    }
    const rejectAuth = (callId: string | null): void => {
      cleanup()
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ v: 1, callId, kind: "error", code: TransportCode.Unauthorized }))
        ws.close(4401, "unauthorized")
      }
      this.active.delete(ws)
    }
    const timer = setTimeout(() => {
      rejectAuth(null)
    }, AUTH_TIMEOUT_MS)

    const onFirstMessage = (data: RawData): void => {
      cleanup()
      try {
        const parsed = JSON.parse(decodeWsFrame(data)) as Record<string, unknown>
        const callId = isUuid(parsed["callId"]) ? parsed["callId"] : null
        if (parsed["v"] !== 1 || parsed["op"] !== "auth" || typeof parsed["token"] !== "string" || !tokenMatches(this.token, parsed["token"])) {
          rejectAuth(callId)
          return
        }
        ws.send(JSON.stringify({ v: 1, callId, kind: "auth", ok: true }))
        ws.once("close", () => {
          this.active.delete(ws)
        })
        this.onConnection(new WsSocketAdapter(ws))
      } catch {
        rejectAuth(null)
      }
    }

    ws.once("close", () => {
      cleanup()
      this.active.delete(ws)
    })
    ws.once("message", onFirstMessage)
  }
}

import { randomBytes } from "node:crypto"
import { request } from "node:http"
import { join } from "node:path"
import type { Duplex } from "node:stream"

import { TTT_VERSION } from "@ttt/core"

/** WebSocket opcodes the control socket uses. */
const Opcode = { Continuation: 0, Text: 1, Close: 8 } as const

/** Payload sizes at or above these need the 16-bit or 64-bit length forms. */
const SHORT_LENGTH_LIMIT = 126
const MEDIUM_LENGTH_LIMIT = 65_536

interface RpcMessage {
  id?: unknown
  result?: unknown
  error?: { message?: unknown }
}

export interface WebSocketFrame {
  fin: boolean
  opcode: number
  payload: Buffer
}

export type RpcCall = (method: string, params: object) => Promise<unknown>

export function codexSocket(codexHome: string): string {
  return join(codexHome, "app-server-control", "app-server-control.sock")
}

/** XORs `payload` in place with the 4-byte WebSocket masking key. */
function applyMask(payload: Buffer, maskKey: Buffer): void {
  for (let index = 0; index < payload.length; index++) payload[index]! ^= maskKey[index % 4]!
}

/** One final text frame; clients must mask, servers must not. */
export function wsFrame(text: string, mask: boolean): Buffer {
  const payload = Buffer.from(text)
  let header: Buffer
  if (payload.length < SHORT_LENGTH_LIMIT) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < MEDIUM_LENGTH_LIMIT) {
    header = Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255])
  } else {
    header = Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(8)])
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  if (!mask) return Buffer.concat([header, payload])
  header[1]! |= 0x80
  const maskKey = randomBytes(4)
  applyMask(payload, maskKey)
  return Buffer.concat([header, maskKey, payload])
}

/** Splits complete frames off `buffer`; `rest` is the incomplete tail to prepend to the next chunk. */
export function wsFrames(buffer: Buffer): { frames: WebSocketFrame[]; rest: Buffer } {
  const frames: WebSocketFrame[] = []
  let frameStart = 0
  for (;;) {
    if (buffer.length < frameStart + 2) break
    const lengthByte = buffer[frameStart + 1]!
    const masked = (lengthByte & 0x80) !== 0
    let payloadLength = lengthByte & 0x7f
    let payloadStart = frameStart + 2
    if (payloadLength === 126) {
      if (buffer.length < frameStart + 4) break
      payloadLength = buffer.readUInt16BE(frameStart + 2)
      payloadStart = frameStart + 4
    }
    if (payloadLength === 127) {
      if (buffer.length < frameStart + 10) break
      payloadLength = Number(buffer.readBigUInt64BE(frameStart + 2))
      payloadStart = frameStart + 10
    }
    const maskKey = masked ? buffer.subarray(payloadStart, payloadStart + 4) : null
    if (maskKey !== null) payloadStart += 4
    if (buffer.length < payloadStart + payloadLength) break
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLength))
    if (maskKey !== null) applyMask(payload, maskKey)
    const firstByte = buffer[frameStart]!
    frames.push({ fin: (firstByte & 0x80) !== 0, opcode: firstByte & 0x0f, payload })
    frameStart = payloadStart + payloadLength
  }
  return { frames, rest: buffer.subarray(frameStart) }
}

function upgrade(socket: string, signal: AbortSignal): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const upgradeRequest = request({
      socketPath: socket,
      path: "/rpc",
      signal,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
    })
    // ponytail: the accept key is not checked; the peer is the owner's private socket, not a network server.
    upgradeRequest.on("upgrade", (_response, stream, head) => {
      if (head.length > 0) stream.unshift(head)
      resolve(stream)
    })
    upgradeRequest.on("response", (response) => {
      response.resume()
      reject(new Error(`control socket answered HTTP ${String(response.statusCode)}`))
    })
    upgradeRequest.on("error", reject)
    upgradeRequest.end()
  })
}

/** App-server JSON-RPC over the Codex control socket (`ws://localhost/rpc`): initialize, run `work`, close. */
export async function codexControl<T>(socket: string, signal: AbortSignal, work: (call: RpcCall) => Promise<T>): Promise<T> {
  const stream = await upgrade(socket, signal)
  const messages: RpcMessage[] = []
  let pendingBytes: Buffer = Buffer.alloc(0)
  let partialText = ""
  let ended = false
  let wakeWaiter = (): void => {}
  stream.on("data", (chunk: Buffer) => {
    const { frames, rest } = wsFrames(Buffer.concat([pendingBytes, chunk]))
    pendingBytes = rest
    for (const frame of frames) {
      if (frame.opcode === Opcode.Close) stream.end()
      if (frame.opcode !== Opcode.Text && frame.opcode !== Opcode.Continuation) continue
      partialText += frame.payload.toString()
      if (!frame.fin) continue
      try {
        messages.push(JSON.parse(partialText) as RpcMessage)
      } catch {
        ended = true
        stream.destroy()
        break
      }
      partialText = ""
    }
    wakeWaiter()
  })
  const onEnd = (): void => {
    ended = true
    wakeWaiter()
  }
  stream.on("close", onEnd)
  stream.on("error", onEnd)
  const onAbort = (): void => { stream.destroy() }
  signal.addEventListener("abort", onAbort)
  let lastId = 0
  const call: RpcCall = async(method, params) => {
    lastId += 1
    const id = lastId
    stream.write(wsFrame(JSON.stringify({ id, method, params }), true))
    for (;;) {
      const reply = messages.find((message) => message.id === id)
      if (reply?.error) throw new Error(`${method}: ${String(reply.error.message)}`)
      if (reply) return reply.result
      if (ended) throw new Error(signal.aborted ? `${method} timed out` : "control socket closed")
      await new Promise<void>((resolve) => { wakeWaiter = resolve })
    }
  }
  try {
    await call("initialize", { clientInfo: { name: "ttt", title: null, version: TTT_VERSION } })
    stream.write(wsFrame(JSON.stringify({ method: "initialized" }), true))
    return await work(call)
  } finally {
    signal.removeEventListener("abort", onAbort)
    stream.destroy()
  }
}

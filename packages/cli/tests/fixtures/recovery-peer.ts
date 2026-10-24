/**
 * Shared test-only peer helpers. Test fixtures only: no product import, no daemon started here.
 * A fake peer listens on the real socket path and records decoded NDJSON frames.
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import type { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sql } from "drizzle-orm"
import type { ActorRef, BoardDatabase, QueryV1 } from "@ttt/board"

import { socketPath } from "../../src/daemon/ownership.ts"

export type FakePeer = {
  home: string
  frames: Record<string, unknown>[]
  close: () => Promise<void>
}

/** Body-reference chunk frames at 65,536-byte offsets; the caller adds kind/messageId/streamId. */
export function chunkFrames(header: Record<string, unknown>, body: Buffer): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = []
  for (let offset = 0; offset < body.length; offset += 65_536) {
    frames.push({ ...header, offset, data: body.subarray(offset, offset + 65_536).toString("base64") })
  }
  return frames
}

/** Replaces one stored message body, by default with 8 MiB+1 bytes, so a later read must stream references. */
export function seedLargeBody(db: BoardDatabase, id: string, body = Buffer.alloc(8 * 1_048_576 + 1, 0x78)): Buffer {
  const sha256 = createHash("sha256").update(body).digest("hex")
  db.write((tx) => {
    tx.run(sql`update messages set body=${body.toString("utf8")},body_bytes=${body.length},body_sha256=${sha256},source_meta='{}' where id=${id}`)
    return { value: undefined, changed: true }
  })
  return body
}

/** Body-reference peek query for one message ID and actor. */
export function bodyRefsQuery(incarnation: string, actor: ActorRef, messageId: string): QueryV1 {
  return { v: 1, queryVersion: 1, callId: randomUUID(), incarnation, op: "peek",
    input: { actor, max: 10, latest: false, only: [messageId], from: null, headersOnly: false, after: null } }
}

/** Starts a private peer home and socket. `answer` returns an NDJSON line, or null for silence. */
export async function startFakePeer(home: string, answer: (frame: Record<string, unknown>) => string | null): Promise<FakePeer> {
  await mkdir(join(home, "run"), { recursive: true })
  const frames: Record<string, unknown>[] = []
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("error", () => { socket.destroy() })
    socket.on("data", (chunk: string) => {
      buffer += chunk
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
        buffer = buffer.slice(newline + 1)
        frames.push(frame)
        const reply = answer(frame)
        if (reply !== null) socket.write(reply.endsWith("\n") ? reply : `${reply}\n`)
      }
    })
  })
  await new Promise<void>((resolve) => { server.listen(socketPath(home), resolve) })
  return {
    home,
    frames,
    close: async() => {
      for (const socket of sockets) socket.destroy()
      if (server.listening) await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      await rm(home, { recursive: true, force: true })
    },
  }
}

/** Fresh private home for a fake peer; caller closes through the returned handle. */
export async function peerHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ttt-peer-"))
}

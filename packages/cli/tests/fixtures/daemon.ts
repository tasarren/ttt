import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import type { Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

import { EngineStore } from "@ttt/engine"
import type { RequestV1 } from "@ttt/core"

import { HomeOwnership, socketPath } from "@ttt/daemon"
import { wsFrame, wsFrames } from "@ttt/harnesses"

const exec = promisify(execFile)
const BIN = new URL("../../src/ttt.ts", import.meta.url).pathname
export type Run = { code: number; stdout: string; stderr: string }
export type Status = { state: string; instanceId: string; configRevision: string; application: { kind: string; code?: string; incarnation?: string } }
export type Frame = Record<string, unknown>

export const SESSION = "00000000-0000-4000-8000-000000000001"
export const ALICE = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000002" }
export const BOB = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }

export async function tempHome(): Promise<string> { return realpath(await mkdtemp(join(tmpdir(), "c-"))) }

/** A store with one session and Alice/Bob; returns its home and incarnation. */
export async function seededHome(): Promise<{ home: string; incarnation: string }> {
  const home = await tempHome()
  const writer = new EngineStore(join(home, "ttt.sqlite")).openWriter()
  const { incarnation } = writer
  writer.close()
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  const at = "2026-10-23T12:00:00.000Z"
  db.exec(`insert into sessions values ('${SESSION}','Alpha','alpha','${at}');
    insert into teammates (id,session_id,name,name_key,origin,created_at) values ('${ALICE.teammateId}','${SESSION}','Alice','alice','tmux','${at}'),
      ('${BOB.teammateId}','${SESSION}','Bob','bob','tmux','${at}')`)
  db.close()
  return { home, incarnation }
}

export function send(store: { incarnation: string; configRevision: string }, body: string): Extract<RequestV1, { op: "send" }> {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store.incarnation, configRevision: store.configRevision,
    caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets: [BOB], body, subject: null, priority: "normal",
      replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
}

/** Runs the real source CLI against one home; a nonzero exit is returned, not thrown. */
export async function ttt(home: string, ...args: string[]): Promise<Run> { return tttEnv(home, {}, ...args) }

/** Same, with extra child environment for a fault preload. */
export async function tttEnv(home: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<Run> { return tttIn(process.cwd(), home, env, ...args) }

/** Same, run from `cwd`: the folder names the project session. */
export async function tttIn(cwd: string, home: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<Run> {
  try {
    return { code: 0, ...await exec(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, TTT_HOME: home, ...env }, timeout: 30_000, maxBuffer: 64 << 20 }) }
  } catch(error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string }
    return { code: typeof failed.code === "number" ? failed.code : -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }
  }
}

const joinedChats = new Set<string>()
/** Runs as `SESSION:NAME` through a shell chat joined once per home (DEC-146 replaces `--as`). */
export async function tttAs(home: string, who: string, ...args: string[]): Promise<Run> {
  const [session = "", name = ""] = who.split(":")
  const env = { TTT_CHAT: `chat-${session}-${name}` }
  if (!joinedChats.has(`${home}\0${who}`)) {
    const joined = await tttEnv(home, env, "join", session, "--name", name)
    assert.equal(joined.code, 0, joined.stderr)
    joinedChats.add(`${home}\0${who}`)
  }
  return tttEnv(home, env, ...args)
}

export function status(run: Run): Status {
  assert.equal(run.code, 0, run.stderr)
  return JSON.parse(run.stdout) as Status
}

/** PIDs whose command line matches `pattern` (daemon guardians and candidates carry their home in argv). */
export async function pids(pattern: string): Promise<number[]> {
  const { stdout } = await exec("pgrep", ["-f", "--", pattern]).catch(() => ({ stdout: "" }))
  return stdout.split("\n").filter(Boolean).map(Number)
}

export async function released(home: string): Promise<void> {
  for (const deadline = Date.now() + 8000; new HomeOwnership(home).probe() === "held" && Date.now() < deadline;) await sleep(25)
  assert.notEqual(new HomeOwnership(home).probe(), "held")
}

/** Stops the daemon, proves no process naming this home survives and deletes the home. */
export async function dispose(home: string): Promise<void> {
  await ttt(home, "daemon", "stop")
  await released(home)
  for (const deadline = Date.now() + 5000; (await pids(home)).length > 0 && Date.now() < deadline;) await sleep(50)
  const left = await pids(home)
  for (const pid of left) process.kill(pid, "SIGKILL")
  assert.deepEqual(left, [], `daemon processes outlived stop; home ${home}`)
  await rm(home, { recursive: true, force: true })
}

/** A raw NDJSON socket to the daemon; `next` waits for the following frame. */
export function connect(home: string): { send: (frame: Frame | Buffer) => void; next: () => Promise<Frame>; closed: () => boolean; end: () => void } {
  const socket = createConnection(socketPath(home))
  const frames: Frame[] = []
  let text = ""
  let closed = false
  socket.setEncoding("utf8")
  socket.on("data", (chunk: string) => {
    text += chunk
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n")) {
      frames.push(JSON.parse(text.slice(0, at)) as Frame)
      text = text.slice(at + 1)
    }
  })
  socket.on("close", () => { closed = true })
  socket.on("error", () => { socket.destroy() })
  return {
    send: (frame) => { socket.write(Buffer.isBuffer(frame) ? frame : `${JSON.stringify(frame)}\n`) },
    next: async() => {
      for (const deadline = Date.now() + 10_000; frames.length === 0;) { assert.ok(Date.now() < deadline, "no daemon frame"); await sleep(10) }
      const frame = frames.shift()
      assert.ok(frame)
      return frame
    },
    closed: () => closed,
    end: () => { socket.destroy() },
  }
}

/** A fake Codex app-server control socket: WebSocket upgrade, then each JSON-RPC request answered by `answer`. */
export function codexControlServer(answer: (rpc: { id?: number; method: string; params?: Record<string, unknown> }) => object | undefined): Server {
  return createServer((conn) => {
    let buffer: Buffer = Buffer.alloc(0), open = false
    conn.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!open) {
        const end = buffer.indexOf("\r\n\r\n")
        if (end < 0) return
        conn.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
        buffer = buffer.subarray(end + 4); open = true
      }
      const { frames, rest } = wsFrames(buffer)
      buffer = rest
      for (const { payload } of frames) {
        const rpc = JSON.parse(payload.toString()) as { id?: number; method: string; params?: Record<string, unknown> }
        const reply = answer(rpc)
        if (rpc.id !== undefined && reply !== undefined) conn.write(wsFrame(JSON.stringify({ id: rpc.id, ...reply }), false))
      }
    })
  })
}

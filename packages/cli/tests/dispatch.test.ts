import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { Socket } from "node:net"
import { test } from "node:test"
import type { TestContext } from "node:test"
import type { Worker } from "node:worker_threads"
import { Dispatcher } from "../src/daemon/dispatch.ts"
import type { StatusResponse, WorkerJob } from "../src/protocol.ts"

const MiB = 1024 * 1024
const READ = 64 * 1024
const RESULT = 8 * MiB
const INSTANCE = "00000000-0000-4000-8000-000000000001"
const LIMIT = { timeout: 120_000 }

/** Exact encoded bytes, including LF. Worker validation is separate from this admission-only seam. */
function request(size?: number): { callId: string; bytes: Buffer } {
  const callId = randomUUID()
  const frame = JSON.stringify({ v: 1, inputVersion: 1, callId, requestId: randomUUID(), padding: "" })
  const padding = size === undefined ? "" : "x".repeat(size - Buffer.byteLength(frame) - 1)
  return { callId, bytes: Buffer.from(`${frame.slice(0, -2)}${padding}"}\n`) }
}

function result(size: number): string { return JSON.stringify({ padding: "x".repeat(size - 15) }) }

/** Real Socket event/flow state, with only writes held so flush and peer failure are deterministic. */
class Peer {
  readonly socket = new Socket()
  readonly frames: string[] = []
  private readonly writes: { frame: string; done: () => void }[] = []

  constructor(t: TestContext) {
    t.mock.method(this.socket, "write", (frame: string, done: () => void) => {
      this.frames.push(frame)
      this.writes.push({ frame, done })
      return false
    })
    // A protocol refusal ends intake. Test cleanup supplies the real close event separately.
    t.mock.method(this.socket, "end", () => this.socket)
  }

  feed(bytes: Buffer): void {
    for (let offset = 0; offset < bytes.length; offset += READ) this.socket.emit("data", bytes.subarray(offset, offset + READ))
  }

  buffered(): number { return this.writes.reduce((sum, item) => sum + Buffer.byteLength(item.frame), 0) }

  flush(index = 0): void {
    const [item] = this.writes.splice(index, 1)
    assert.ok(item, "expected an outstanding write")
    item.done()
  }

  flushAll(): void { while (this.writes.length > 0) this.flush() }
}

/** Actual Dispatcher, controlled worker post/completion seam. No SQLite or worker scheduling claim. */
class DispatchCase {
  readonly dispatcher: Dispatcher
  readonly peers: Peer[] = []
  readonly posted: WorkerJob[] = []
  private readonly t: TestContext
  // Dispatcher uses only postMessage; this test-owned double never pretends to run a worker or DB.
  private readonly writer = { postMessage: (job: WorkerJob): void => { this.posted.push(job) } } as Worker
  private readonly pending: WorkerJob[] = []
  private posts = 0

  constructor(t: TestContext, controlBytes?: number) {
    this.t = t
    this.dispatcher = new Dispatcher({ instanceId: INSTANCE, unavailable: () => null, control: ({ callId }) => {
      const status: StatusResponse = { v: 1, callId, kind: "status", home: "/", instanceId: INSTANCE,
        packageVersion: "0.2.0", configRevision: "a".repeat(64), control: { min: 1, max: 1 }, api: { min: 1, max: 1 },
        state: "ready", application: { kind: "unavailable", code: "STARTING" } }
      if (controlBytes !== undefined) status.home += "x".repeat(controlBytes - Buffer.byteLength(JSON.stringify(status)) - 1)
      return status
    } })
    t.after(async() => {
      await Promise.all(this.peers.map((peer) => new Promise<void>((resolve) => {
        if (peer.socket.closed) { resolve(); return }
        peer.socket.once("close", resolve)
        peer.socket.destroy()
      })))
      this.attach()
      for (let count = 0; this.active() !== undefined; count++) {
        assert.ok(count < 300, "bounded admitted work must finish during cleanup")
        this.complete()
      }
      for (const peer of this.peers) peer.flushAll()
      await this.dispatcher.close()
    })
  }

  peer(): Peer {
    const peer = new Peer(this.t)
    this.peers.push(peer)
    this.dispatcher.accept(peer.socket)
    return peer
  }

  private attached = false
  attach(): void {
    if (this.attached) return
    this.attached = true
    this.dispatcher.attach(this.writer, [])
  }

  active(): WorkerJob | undefined {
    this.pending.push(...this.posted.slice(this.posts))
    this.posts = this.posted.length
    return this.pending[0]
  }

  complete(frame = "{}"): WorkerJob {
    const job = this.active()
    assert.ok(job, "expected a dispatched worker job")
    this.pending.shift()
    this.dispatcher.done(this.writer, { kind: "done", jobId: job.jobId, frame, stream: null })
    return job
  }
}

test("global 127/128/129 job admission retains accepted work and recovers a released slot", LIMIT, (t) => {
  const f = new DispatchCase(t)
  const peers = Array.from({ length: 17 }, () => f.peer())
  const accepted: string[] = []
  for (let index = 0; index < 128; index++) {
    const next = request()
    accepted.push(next.callId)
    peers[Math.floor(index / 8)]!.feed(next.bytes)
    assert.equal(peers.flatMap((peer) => peer.frames).length, 0, `job ${index + 1} accepted without reply`)
  }
  const refused = request()
  peers[16]!.feed(refused.bytes)
  assert.equal((JSON.parse(peers[16]!.frames[0]!) as { code: string }).code, "BUSY")
  f.attach()
  const first = f.complete()
  assert.equal(first.type, "execute")
  peers[16]!.flush()
  const retry = request()
  peers[16]!.feed(retry.bytes)
  accepted.push(retry.callId)
  for (const peer of peers) peer.flushAll()
  while (f.active() !== undefined) {
    f.complete()
    for (const peer of peers) peer.flushAll()
  }
  assert.deepEqual(f.posted.map((job) => job.type === "execute" ? job.callId : "wrong lane").sort(), accepted.sort())
  assert.equal(f.posted.length, 129, "refused call never reaches a worker")
})

for (const limit of [16 * MiB, 64 * MiB]) test(`${limit / MiB} MiB input counts queued, running and partial bytes at -1/equal/+1`, LIMIT, (t) => {
  const f = new DispatchCase(t)
  f.attach()
  const peers = Array.from({ length: limit === 16 * MiB ? 1 : 11 }, () => f.peer())
  let remaining = limit - 1
  let index = 0
  let admitted = 0
  while (remaining > 0) {
    const bytes = Math.min(6 * MiB, remaining)
    const peer = limit === 16 * MiB ? peers[0]! : peers[index++]!
    peer.feed(request(bytes).bytes)
    remaining -= bytes
    admitted++
  }
  assert.equal(f.posted.length, 1, "paused writer retains input for all queued calls")
  assert.equal(peers.flatMap((peer) => peer.frames).length, 0)
  const last = peers.at(-1)!
  last.feed(Buffer.from(" "))
  assert.equal(last.frames.length, 0, "exact byte cap fits, including one partial byte")
  // Model an already-delivered read after pause. Admission must refuse before retaining its extra byte.
  last.feed(Buffer.from(" "))
  assert.equal((JSON.parse(last.frames[0]!) as { code: string }).code, "BUSY")
  assert.equal(f.posted.length, 1)
  while (f.active() !== undefined) {
    f.complete()
    for (const peer of peers) peer.flushAll()
  }
  assert.equal(f.posted.length, admitted, "overload never discards an admitted mutation")
})

test("writer queues are round-robin between connections and FIFO within each connection", LIMIT, (t) => {
  const f = new DispatchCase(t)
  const a = f.peer(), b = f.peer(), c = f.peer()
  const groups = [a, b, c].map((peer) => Array.from({ length: 3 }, () => {
    const next = request()
    peer.feed(next.bytes)
    return next.callId
  }))
  f.attach()
  for (let count = 0; count < 9; count++) {
    f.complete()
    for (const peer of [a, b, c]) peer.flushAll()
  }
  assert.deepEqual(f.posted.map((job) => job.type === "execute" ? job.callId : "wrong lane"),
    [0, 1, 2].flatMap((index) => groups.map((group) => group[index])))
})

for (const delta of [-1, 0, 1]) test(`worker output at 8 MiB ${delta >= 0 ? "+" : ""}${delta} includes its LF`, LIMIT, (t) => {
  const f = new DispatchCase(t)
  const peer = f.peer()
  peer.feed(request().bytes)
  f.attach()
  const frame = result(RESULT + delta)
  assert.equal(Buffer.byteLength(frame) + 1, RESULT + delta)
  f.complete(frame)
  assert.equal(peer.frames.length, delta === 1 ? 0 : 1)
  assert.equal(peer.socket.destroyed, delta === 1, "oversized worker reply cannot cross its reservation")
  if (delta !== 1) peer.flush()
})

test("socket application reservation plus control slot fits exactly; next job waits for actual flush", LIMIT, (t) => {
  const f = new DispatchCase(t, READ)
  const peer = f.peer()
  peer.feed(request().bytes)
  peer.feed(request().bytes)
  f.attach()
  assert.equal(f.posted.length, 1)
  f.complete(result(RESULT))
  assert.equal(f.posted.length, 1, "completion alone does not release unflushed output")
  peer.feed(Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "status" })}\n`))
  assert.equal(peer.buffered(), RESULT + READ)
  peer.flush(1)
  assert.equal(f.posted.length, 1, "control flush does not release application bytes")
  peer.flush()
  assert.equal(f.posted.length, 2)
  f.complete()
  peer.flush()
})

test("56 MiB application reservations plus 128 control slots stay within 64 MiB globally", LIMIT, (t) => {
  const f = new DispatchCase(t, READ)
  const peers = Array.from({ length: 128 }, () => f.peer())
  f.attach()
  for (let index = 0; index < 8; index++) {
    peers[index]!.feed(request().bytes)
    if (index < 7) f.complete(result(RESULT))
  }
  assert.equal(f.posted.length, 7, "eighth result reservation waits before posting to worker")
  for (const peer of peers) peer.feed(Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "status" })}\n`))
  assert.equal(peers.reduce((sum, peer) => sum + peer.buffered(), 0), 64 * MiB)
  for (const peer of peers) peer.flush(peer.buffered() > READ ? 1 : 0)
  assert.equal(f.posted.length, 7, "control slots are separate headroom, not free application budget")
  peers[0]!.flush()
  assert.equal(f.posted.length, 8)
  f.complete(result(RESULT))
  assert.equal(peers.reduce((sum, peer) => sum + peer.buffered(), 0), 56 * MiB)
})

/**
 * Output and body-sink failures after the daemon answered. A call whose output did not complete never
 * reports success, and its recovery envelope stays. Fake peers and fake connections only: this proves the
 * client's output/cleanup ordering, not daemon commit or replay.
 */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"

import { sql } from "drizzle-orm"
import { MailboxOperations, canonicalJson, openWriter } from "@ttt/board"
import type { ActorRef, QueryV1, RequestV1 } from "@ttt/board"

import { CliError } from "../src/cli-error.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import type { ApiCall, ApiOutcome, BodySink } from "../src/client/connection.ts"
import { executeDurably, retrySaved } from "../src/client/invoke.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { RecoveryStore } from "../src/client/recovery.ts"
import { bodyRefsQuery, chunkFrames, peerHome, seedLargeBody, startFakePeer } from "./fixtures/recovery-peer.ts"
import type { FakePeer } from "./fixtures/recovery-peer.ts"

const LIMIT = { timeout: 60_000 }
const NOW = "2026-10-23T12:00:00.000Z"
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE: ActorRef = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000002" }
const BOB: ActorRef = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }
const MESSAGE = "ttt-20261023-120000-00000000"

type Done = (error?: Error | null) => void

function failsWith(exitCode: number, message: RegExp): (error: unknown) => boolean {
  return (error) => error instanceof CliError && error.exitCode === exitCode && message.test(error.message)
}

/** Registers a cleanup. A `home` cleanup removes that fixture home and is skipped after any earlier failure. */
type Defer = (cleanup: () => unknown, home?: string) => void

/**
 * One teardown per test, run last-registered first even after a failed assertion. Fixtures register their
 * home removal before opening handles, so every DB, server, client and held sink closes before `rm`.
 * A failed close preserves every later home for inspection and reports it with the close error.
 */
function teardown(t: TestContext): Defer {
  const cleanups: { run: () => unknown; home: string | undefined }[] = []
  t.after(async() => {
    const errors: unknown[] = []
    for (const { run, home } of cleanups.toReversed()) {
      if (home !== undefined && errors.length > 0) {
        errors.push(new Error(`fixture home preserved after failed teardown: ${home}`))
        continue
      }
      try { await run() } catch(error) { errors.push(error) }
    }
    if (errors.length > 0) throw new AggregateError(errors, "test teardown failed")
  })
  return (run, home) => { cleanups.push({ run, home }) }
}

async function scratch(defer: Defer, prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  defer(() => rm(home, { recursive: true, force: true }), home)
  return home
}

function send(store: { incarnation: string; configRevision: string }, body: string): RequestV1 {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store.incarnation, configRevision: store.configRevision,
    caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets: [BOB], body, subject: null, priority: "normal",
      replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
}

/** A real Board peek whose single body exceeds the inline result limit, served as a complete valid stream. */
async function streamed(defer: Defer): Promise<{ query: QueryV1; answer: (frame: Record<string, unknown>) => string }> {
  const home = await scratch(defer, "ttt-output-store-")
  const db = openWriter(join(home, "ttt.sqlite"))
  defer(() => { db.close() })
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION},'Alpha','alpha',${NOW})`)
    for (const [actor, name] of [[ALICE, "Alice"], [BOB, "Bob"]] as const) {
      tx.run(sql`insert into teammates (id,session_id,name,name_key,origin,created_at)
        values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'tmux',${NOW})`)
    }
    return { value: undefined, changed: true }
  })
  const store = { incarnation: db.incarnation, configRevision: "a".repeat(64) }
  const mail = new MailboxOperations(db, store)
  const sent = mail.execute(send(store, "placeholder"), "2026-10-23T12:00:01.000Z")
  assert.ok(sent.result.op === "send")
  const id = sent.result.data.message.messageId
  const body = seedLargeBody(db, id)
  const sha256 = createHash("sha256").update(body).digest("hex")
  const query = bodyRefsQuery(store.incarnation, BOB, id)
  const result = mail.query(query, "2026-10-23T12:00:02.000Z")
  assert.equal(result.kind, "body-refs")
  const metadataSha256 = createHash("sha256").update(canonicalJson(result)).digest("hex")
  const answer = (frame: Record<string, unknown>): string => {
    const header = { v: 1, callId: frame["callId"], requestId: null, incarnation: frame["incarnation"] }
    const streamId = randomUUID()
    const lines: unknown[] = [
      { ...header, outcome: "observed", kind: "result-start", streamId, result, metadataSha256 },
      ...chunkFrames({ ...header, kind: "result-chunk", streamId, messageId: id }, body),
      { ...header, kind: "result-end", streamId, metadataSha256, bodies: [{ messageId: id, bytes: body.length, sha256 }] },
    ]
    return lines.map((line) => JSON.stringify(line)).join("\n")
  }
  return { query, answer }
}

/** A fake daemon socket that answers each decoded frame with `answer`; its close also removes its home. */
async function fakePeer(defer: Defer, answer: (frame: Record<string, unknown>) => string): Promise<FakePeer> {
  const peer = await startFakePeer(await peerHome(), answer)
  defer(() => peer.close())
  return peer
}

/** Opens a client whose close is registered before any test step can fail. */
async function client(defer: Defer, home: string): Promise<DaemonConnection> {
  const conn = await DaemonConnection.open(home)
  defer(() => { conn.close() })
  return conn
}

/** A sink that holds its first slice until released, counting every slice it receives. */
function heldSink(defer: Defer): { sink: BodySink; slices: () => number; release: () => void } {
  let count = 0
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  // Released at teardown too, so a failed assertion cannot strand the client's receive continuation.
  defer(() => { release() })
  return { sink: async() => { count += 1; await held }, slices: () => count, release: () => { release() } }
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition not reached within 10 s")
    await sleep(10)
  }
}

test("a body sink that outlives the call deadline cannot revive the call", LIMIT, async(t) => {
  const defer = teardown(t)
  const { query, answer } = await streamed(defer)
  const peer = await fakePeer(defer, answer)
  const conn = await client(defer, peer.home)
  const held = heldSink(defer)
  let resolved = false
  const started = Date.now()
  const call = conn.call({ type: "query", query }, held.sink).then((outcome) => { resolved = true; return outcome })
  await assert.rejects(call, failsWith(3, /did not answer within 5000 ms; outcome unknown/))
  assert.ok(Date.now() - started >= 4_500)
  assert.equal(held.slices(), 1)
  held.release()
  await sleep(100)
  assert.equal(resolved, false, "late sink resolution never settles the call")
  assert.equal(held.slices(), 1, "no slice is delivered after the failure")
  await assert.rejects(conn.call({ type: "query", query }), failsWith(3, /did not answer/), "the connection stays failed")
  assert.equal(peer.frames.length, 1, "nothing is sent after the failure")
})

test("connection loss during a held body sink rejects the call; the late sink cannot settle it", LIMIT, async(t) => {
  const defer = teardown(t)
  const { query, answer } = await streamed(defer)
  const peer = await fakePeer(defer, answer)
  const conn = await client(defer, peer.home)
  const held = heldSink(defer)
  let resolved = false
  const call = conn.call({ type: "query", query }, held.sink).then((outcome) => { resolved = true; return outcome })
  await until(() => held.slices() === 1)
  conn.close()
  await assert.rejects(call, failsWith(3, /daemon connection closed; pending outcomes are unknown/))
  held.release()
  await sleep(100)
  assert.equal(resolved, false)
  assert.equal(held.slices(), 1)
})

test("a failing body sink reports unresolved output, not a daemon frame fault", LIMIT, async(t) => {
  const defer = teardown(t)
  const { query, answer } = await streamed(defer)
  const peer = await fakePeer(defer, answer)
  const conn = await client(defer, peer.home)
  let slices = 0
  const sink: BodySink = () => { slices += 1; throw new Error("disk full") }
  await assert.rejects(conn.call({ type: "query", query }, sink), failsWith(3, /^output failed: disk full; recovery record retained$/))
  await sleep(100)
  assert.equal(slices, 1)
  await assert.rejects(conn.call({ type: "query", query }), failsWith(3, /output failed/))
})

test("a failed output callback or stream error is sticky and stops later writes", LIMIT, async() => {
  let writes = 0
  const failing = new Writable({ write(_chunk: unknown, _encoding: BufferEncoding, done: Done) { writes += 1; done(new Error("EPIPE callback")) } })
  const output = new RecoveryOutput(failing)
  // As in production: close inside the first rejection handler, before any later write.
  await assert.rejects(output.write("first").catch((error: unknown) => { output.close(); throw error }), /EPIPE callback/)
  assert.equal(failing.listenerCount("error"), 1, "a failed output keeps its error listener")
  // A deterministic stream error after close; without the kept listener `emit` throws it.
  assert.doesNotThrow(() => failing.emit("error", new Error("delayed EPIPE")))
  await assert.rejects(output.write("second"), /EPIPE callback/)
  await assert.rejects(output.body(MESSAGE, Buffer.from("x")), /EPIPE callback/)
  assert.equal(writes, 1)

  let accepted = 0
  const healthy = new Writable({ write(_chunk: unknown, _encoding: BufferEncoding, done: Done) { accepted += 1; done() } })
  const watched = new RecoveryOutput(healthy)
  await watched.write("ok")
  healthy.emit("error", new Error("EIO event"))
  await assert.rejects(watched.write("after"), /EIO event/)
  assert.equal(accepted, 1)
  watched.close()
  assert.equal(healthy.listenerCount("error"), 1, "a failed output keeps its error listener")

  const idle = new Writable({ write(_chunk: unknown, _encoding: BufferEncoding, done: Done) { done() } })
  const clean = new RecoveryOutput(idle)
  await clean.write("ok")
  clean.close()
  assert.equal(idle.listenerCount("error"), 0, "close after successful output removes the listener")
})

test("closing during a stalled write keeps the error listener for its late failure", LIMIT, async() => {
  let late: Done | undefined
  const stream = new Writable({ write(_chunk: unknown, _encoding: BufferEncoding, done: Done) { late = done } })
  const output = new RecoveryOutput(stream)
  await assert.rejects(output.write("x"), /output stalled; recovery record retained/)
  output.close()
  assert.equal(stream.listenerCount("error"), 1)
  // Without the kept listener this late error would be an uncaught stream error.
  late?.(new Error("late EPIPE"))
  await sleep(50)
  await assert.rejects(output.write("y"), /output stalled/)
})

/** A fake connection: records each executed request and optionally streams one body slice through the sink. */
function fakeConnection(outcome: (request: RequestV1) => ApiOutcome, slice: string | null): { connection: DaemonConnection; requests: RequestV1[] } {
  const requests: RequestV1[] = []
  const connection = {
    call: async(frame: ApiCall, sink?: BodySink): Promise<ApiOutcome> => {
      if (frame.type !== "execute") throw new Error(`unexpected ${frame.type} call`)
      const { request } = frame
      requests.push(request)
      if (slice !== null) await sink?.(MESSAGE, Buffer.from(slice))
      return outcome(request)
    },
  }
  return { connection: connection as unknown as DaemonConnection, requests }
}

function failingOutput(): RecoveryOutput {
  return new RecoveryOutput(new Writable({ write(_chunk: unknown, _encoding: BufferEncoding, done: Done) { done(new Error("EPIPE stdout")) } }))
}

function collected(): { output: RecoveryOutput; text: () => string } {
  const chunks: string[] = []
  const stream = new Writable({ write(chunk: Buffer, _encoding: BufferEncoding, done: Done) { chunks.push(chunk.toString("utf8")); done() } })
  return { output: new RecoveryOutput(stream), text: () => chunks.join("") }
}

test("an output failure after dispatch retains the exact envelope; only a delivered retry removes it", LIMIT, async(t) => {
  const defer = teardown(t)
  const committed = (request: RequestV1): ApiOutcome => ({ kind: "result", outcome: "committed", requestId: request.requestId,
    incarnation: request.incarnation, result: { resultVersion: 1, op: "send" }, nextRequestId: null })
  const rejected = (request: RequestV1): ApiOutcome => ({ kind: "error", code: "BUSY", requestId: request.requestId, incarnation: request.incarnation })
  const cases: [string, (request: RequestV1) => ApiOutcome, string | null, RegExp, RegExp | null][] = [
    ["committed result", committed, null, /: committed result not delivered; recovery record retained \(.*EPIPE stdout/, null],
    ["streamed body slice", committed, "slice", /: outcome\/output unresolved; recovery record [0-9a-f-]{36} retained \(.*EPIPE stdout/, null],
    ["rejection", rejected, null, /: rejection BUSY not delivered; recovery record retained \(.*EPIPE stdout/, /BUSY; recovery record retained$/],
  ]
  for (const [name, outcome, slice, failure, retried] of cases) {
    const home = await scratch(defer, "ttt-output-home-")
    const store = await RecoveryStore.open(home)
    const request = send({ incarnation: randomUUID(), configRevision: "a".repeat(64) }, name)
    const first = fakeConnection(outcome, slice)
    await assert.rejects(executeDurably({ store, connection: first.connection, output: failingOutput(), request }), failsWith(3, failure), name)
    assert.equal(first.requests.length, 1, name)
    const kept = (await store.list()).items
    assert.equal(kept.length, 1, `${name}: envelope retained`)
    const [only] = kept
    assert.ok(only !== undefined)
    assert.equal(only.condition, "pending", name)
    assert.equal(only.requestId, request.requestId, name)
    const saved = await store.load(request.requestId, request.incarnation)
    assert.equal(saved.text, canonicalJson(request), `${name}: envelope bytes unchanged`)

    const second = fakeConnection(outcome, slice)
    const out = collected()
    const retry = retrySaved({ store, connection: second.connection, output: out.output, saved })
    if (retried === null) {
      await retry
      assert.equal((await store.list()).items.length, 0, `${name}: delivered retry removes the envelope`)
    } else {
      await assert.rejects(retry, failsWith(1, retried), name)
      assert.equal((await store.list()).items.length, 1, `${name}: a delivered rejection keeps the envelope`)
    }
    assert.equal(second.requests.length, 1, name)
    assert.equal(canonicalJson(second.requests[0]), canonicalJson(request), `${name}: retry sends the exact saved request`)
    assert.equal(out.text().trim().split("\n").filter((line) => !line.includes("\"body-chunk\"")).length, 1, `${name}: one outcome line`)
  }
})

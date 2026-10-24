/**
 * Application transport against the real source daemon and against a fake peer. The daemon runs under the
 * test-only preload so its process IDs are known and proven gone before its home is deleted.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { promises as fsp, rmSync } from "node:fs"
import type { PathLike } from "node:fs"
import { chmod, mkdir, mkdtemp, lstat, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { Readable, Writable } from "node:stream"
import { bodyRefsQuery, chunkFrames, peerHome, seedLargeBody, startFakePeer } from "./fixtures/recovery-peer.ts"
import { Socket, createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

import { sql } from "drizzle-orm"
import { BODY_LIMIT, CHUNK_LIMIT, MailboxOperations, REQUEST_LIMIT, RESULT_LIMIT, canonicalJson, openReader, openWriter } from "@ttt/board"
import type { ActorRef, BoardDatabase, PageKeyV1, QueryV1, RequestV1 } from "@ttt/board"

import { CliError } from "../src/cli-error.ts"
import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload } from "../src/args.ts"
import { RecoveryStore, recordRef } from "../src/client/recovery.ts"
import type { RecoveryItem } from "../src/client/recovery.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { executeDurably, retrySaved } from "../src/client/invoke.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import type { ApiCall, ApiOutcome, BodySink } from "../src/client/connection.ts"
import { probeOwnership, socketPath } from "../src/daemon/ownership.ts"
import { CHUNK_FRAME_LIMIT } from "../src/protocol.ts"

const run = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const PRELOAD = new URL("../../../.orchestrator/scripts/verification/foundation-store/daemon-preload.mjs", import.meta.url).pathname
const TRACE_DIR = new URL("../../../.orchestrator/tmp/task-15/", import.meta.url).pathname
const LIMIT = { timeout: 120_000 }
const NOW = "2026-10-23T12:00:00.000Z"
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE: ActorRef = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000002" }
const BOB: ActorRef = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }
const CAROL: ActorRef = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000004" }
const FAKE_INCARNATION = "00000000-0000-4000-8000-0000000000ff"

type Store = { home: string; incarnation: string; configRevision: string }

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function seed(db: BoardDatabase): void {
  const teammates = [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"]] as const
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION},'Alpha','alpha',${NOW})`)
    for (const [actor, name] of teammates) {
      tx.run(sql`insert into teammates (id,session_id,name,name_key,origin,created_at)
        values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'tmux',${NOW})`)
    }
    return { value: undefined, changed: true }
  })
}

/** A seeded store served by a real daemon; teardown stops it and proves every daemon process exited. */
async function daemon(t: TestContext, prepare?: (db: BoardDatabase) => void, fault?: string):
Promise<Store & { restart: () => Promise<void>; trace: string; env: NodeJS.ProcessEnv }> {
  await mkdir(TRACE_DIR, { recursive: true })
  const home = await mkdtemp(join(tmpdir(), "ttt-recovery-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  const { incarnation } = db
  try {
    seed(db)
    prepare?.(db)
  } finally { db.close() }
  const trace = join(TRACE_DIR, `trace-${randomUUID()}.jsonl`)
  const env = { ...process.env, TTT_HOME: home, NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace }
  t.after(async() => {
    await run(process.execPath, [BIN, "daemon", "stop"], { env, timeout: 15_000 })
    const owners = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; mode?: string; pid: number })
      .filter((row) => row.event === "process-start" && row.mode?.startsWith("--ttt-") === true)
    const deadline = Date.now() + 5000
    while ((probeOwnership(home) === "held" || owners.some((row) => alive(row.pid))) && Date.now() < deadline) await sleep(25)
    assert.equal(probeOwnership(home), "available", `ownership still held; home kept: ${home}`)
    for (const row of owners) assert.equal(alive(row.pid), false, `daemon process ${row.pid} still present; home kept: ${home}`)
    await rm(home, { recursive: true, force: true })
  })
  // A test fault applies to the first owner only; a restarted owner runs unmodified.
  let first = fault === undefined ? env : { ...env, TTT_TEST_DAEMON_FAULT: fault }
  const start = async(): Promise<string> => {
    const { stdout } = await run(process.execPath, [BIN, "daemon", "start"], { env: first, timeout: 15_000 })
    first = env
    const status = JSON.parse(stdout) as { state: string; configRevision: string; application: { incarnation?: string } }
    assert.equal(status.state, "ready")
    assert.equal(status.application.incarnation, incarnation, "restart preserves the store incarnation")
    return status.configRevision
  }
  const configRevision = await start()
  // Restart through the public lifecycle: stop must release ownership before the next owner starts.
  const restart = async(): Promise<void> => {
    await run(process.execPath, [BIN, "daemon", "stop"], { env, timeout: 15_000 })
    assert.equal(probeOwnership(home), "available")
    assert.equal(await start(), configRevision)
  }
  return { home, incarnation, configRevision, restart, trace, env }
}

type TraceRow = { event: string; pid: number; mode?: string; role?: string; at: number }
/** Waits until the daemon trace contains a row that satisfies `found`, then returns every row. */
async function traced(trace: string, found: (row: TraceRow) => boolean, ms = 10_000): Promise<TraceRow[]> {
  const deadline = Date.now() + ms
  for (;;) {
    const rows = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as TraceRow)
    if (rows.some(found)) return rows
    assert.ok(Date.now() < deadline, "expected daemon trace event did not appear")
    await sleep(25)
  }
}

function send(store: Pick<Store, "incarnation" | "configRevision">, body: string, targets: ActorRef[] = [BOB]): Extract<RequestV1, { op: "send" }> {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store.incarnation, configRevision: store.configRevision,
    caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets, body, subject: null, priority: "normal",
      replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
}
const fake = { incarnation: FAKE_INCARNATION, configRevision: "a".repeat(64) }

function inbox(store: Pick<Store, "incarnation">, actor: ActorRef): QueryV1 {
  return { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: store.incarnation, op: "inbox", input: { actor } }
}

/** A fake daemon socket backed by the shared fixture. `answer` returns a raw NDJSON reply line, or null. */
async function fakePeer(t: TestContext, answer: (frame: Record<string, unknown>) => string | null): Promise<{ home: string; frames: Record<string, unknown>[] }> {
  const peer = await startFakePeer(await peerHome(), answer)
  t.after(async() => { await peer.close() })
  return { home: peer.home, frames: peer.frames }
}

function failsWith(exitCode: number, message: RegExp): (error: unknown) => boolean {
  return (error) => error instanceof CliError && error.exitCode === exitCode && message.test(error.message)
}

function variant<T>(base: T, edit: (copy: T) => void): T {
  const copy = structuredClone(base)
  edit(copy)
  return copy
}

/** Answers a query or result-only lookup with `result` as a correlated observed frame. */
function observedFrame(result: unknown): (frame: Record<string, unknown>) => string {
  return (frame) => JSON.stringify({ v: 1, callId: frame["callId"], requestId: frame["op"] === "result" ? (frame["input"] as { requestId: string }).requestId : null,
    incarnation: frame["incarnation"], outcome: "observed", kind: "result", result, nextRequestId: null })
}

/** One call against a fake peer: `null` expects success, a pattern expects that invalid-frame failure. */
async function served(t: TestContext, call: ApiCall, answer: (frame: Record<string, unknown>) => string, expected: RegExp | null, sink?: BodySink): Promise<void> {
  const peer = await fakePeer(t, answer)
  const conn = await DaemonConnection.open(peer.home)
  try {
    if (expected === null) assert.equal((await conn.call(call, sink)).kind, "result")
    else await assert.rejects(conn.call(call, sink), failsWith(4, expected), String(expected))
  } finally { conn.close() }
}

/** Answers every `[name, query, result, expectation]` row from its own fake peer; `null` means the row must succeed. */
async function servedRows(t: TestContext, rows: [string, QueryV1, unknown, RegExp | null][]): Promise<void> {
  for (const [name, query, result, expected] of rows) {
    await served(t, { type: "query", query }, observedFrame(result), expected === null ? null : new RegExp(`result: .*${expected.source}`))
      .catch((error: unknown) => { throw new Error(name, { cause: error }) })
  }
}

/** A local store with real Board results to serve from a fake peer. */
async function localStore(t: TestContext): Promise<{ db: BoardDatabase; mail: MailboxOperations; at: (second: number) => string; store: Pick<Store, "incarnation" | "configRevision"> }> {
  const home = await mkdtemp(join(tmpdir(), "ttt-results-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.after(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  seed(db)
  const store = { incarnation: db.incarnation, configRevision: "a".repeat(64) }
  return { db, mail: new MailboxOperations(db, store), at: (second) => `2026-10-23T12:00:${String(second).padStart(2, "0")}.000Z`, store }
}

test("one persistent socket commits, replays, conflicts, looks up and queries", LIMIT, async(t) => {
  const store = await daemon(t)
  const conn = await DaemonConnection.open(store.home)
  t.after(() => { conn.close() })
  const request = send(store, "hello over the socket")
  const first = await conn.call({ type: "execute", request })
  assert.ok(first.kind === "result")
  assert.equal(first.outcome, "committed")
  assert.equal(first.requestId, request.requestId)
  // Two in-flight calls for one request key correlate independently by callId.
  for (const again of await Promise.all([conn.call({ type: "execute", request }), conn.call({ type: "execute", request })])) {
    assert.ok(again.kind === "result")
    assert.equal(again.outcome, "replay")
    assert.deepEqual(again.result, first.result)
  }
  const conflict = await conn.call({ type: "execute", request: { ...request, input: { ...request.input, body: "changed" } } })
  assert.deepEqual(conflict, { kind: "error", code: "REQUEST_KEY_CONFLICT", requestId: request.requestId, incarnation: store.incarnation })
  const found = await conn.call({ type: "lookup", incarnation: store.incarnation, requestId: request.requestId, request })
  assert.ok(found.kind === "result")
  assert.equal(found.outcome, "observed")
  assert.deepEqual(found.result, first.result)
  const resultOnly = await conn.call({ type: "lookup", incarnation: store.incarnation, requestId: request.requestId, request: null })
  assert.ok(resultOnly.kind === "result")
  assert.deepEqual(resultOnly.result, first.result)
  const absent = randomUUID()
  assert.deepEqual(await conn.call({ type: "lookup", incarnation: store.incarnation, requestId: absent, request: null }),
    { kind: "missing", requestId: absent, incarnation: store.incarnation })
  const counts = await conn.call({ type: "query", query: inbox(store, BOB) })
  assert.ok(counts.kind === "result")
  assert.equal(counts.outcome, "observed")
  assert.equal((counts.result as { data: { eligibleUnread: number } }).data.eligibleUnread, 1)
})

test("client rejects malformed or uncorrelated daemon frames as invalid", LIMIT, async(t) => {
  const header = (frame: Record<string, unknown>): Record<string, unknown> => ({ v: 1, callId: frame["callId"], requestId: frame["requestId"], incarnation: frame["incarnation"] })
  const cases: [string, (frame: Record<string, unknown>) => unknown, RegExp][] = [
    ["bare result", (frame) => ({ v: 1, callId: frame["callId"], kind: "result" }), /invalid daemon frame: result fields/],
    ["wrong requestId", (frame) => ({ ...header(frame), requestId: randomUUID(), outcome: "committed", kind: "result", result: {}, nextRequestId: null }), /correlation/],
    ["error with null IDs", (frame) => ({ ...header(frame), requestId: null, incarnation: null, outcome: "rejected", kind: "error", code: "BUSY" }), /error correlation/],
    ["unknown code", (frame) => ({ ...header(frame), outcome: "rejected", kind: "error", code: "NOPE" }), /invalid daemon frame: error$/],
    ["unknown callId", (frame) => ({ ...header(frame), callId: randomUUID(), outcome: "rejected", kind: "error", code: "BUSY" }), /unknown callId/],
    ["start without streamId", (frame) => ({ ...header(frame), outcome: "committed", kind: "result-start", result: {}, metadataSha256: "0".repeat(64) }), /result-start fields/],
    ["chunk without stream", (frame) => ({ ...header(frame), kind: "result-chunk", streamId: randomUUID(), messageId: "ttt-20261023-120000-00000000", offset: 0, data: "" }), /chunk without stream/],
    ["undecodable result", (frame) => ({ ...header(frame), outcome: "committed", kind: "result", result: {}, nextRequestId: null }), /invalid daemon frame: result:/],
    ["observed outcome for a mutation", (frame) => ({ ...header(frame), outcome: "observed", kind: "result", result: {}, nextRequestId: null }), /invalid daemon frame: result$/],
  ]
  for (const [name, reply, message] of cases) {
    const peer = await fakePeer(t, (frame) => JSON.stringify(reply(frame)))
    const conn = await DaemonConnection.open(peer.home)
    await assert.rejects(conn.call({ type: "execute", request: send(fake, name) }), failsWith(4, message), name)
    await assert.rejects(conn.call({ type: "execute", request: send(fake, name) }), failsWith(4, /invalid daemon frame/), `${name} keeps the connection failed`)
    conn.close()
    assert.equal(peer.frames.length, 1, `${name} sent nothing after failure`)
  }
  const refused = await fakePeer(t, () => JSON.stringify({ v: 1, callId: null, requestId: null, incarnation: null, outcome: "rejected", kind: "error", code: "INVALID_UTF8" }))
  const conn = await DaemonConnection.open(refused.home)
  await assert.rejects(conn.call({ type: "execute", request: send(fake, "refused") }), failsWith(4, /daemon refused the connection: INVALID_UTF8/))
  conn.close()
})

test("a correlated error binds the request copied at call time", LIMIT, async(t) => {
  const peer = await fakePeer(t, (frame) => JSON.stringify({ v: 1, callId: frame["callId"], requestId: frame["requestId"], incarnation: frame["incarnation"],
    outcome: "rejected", kind: "error", code: "BUSY" }))
  const conn = await DaemonConnection.open(peer.home)
  t.after(() => { conn.close() })
  const request = send(fake, "original")
  const original = request.requestId
  const call = conn.call({ type: "execute", request })
  request.requestId = randomUUID()
  request.input.body = "changed"
  assert.deepEqual(await call, { kind: "error", code: "BUSY", requestId: original, incarnation: FAKE_INCARNATION })
  const wire = peer.frames[0]
  assert.ok(wire)
  assert.equal(wire["requestId"], original)
  assert.equal((wire["input"] as { body: unknown }).body, "original")
})

test("unsent calls over the outstanding count or bytes are refused before any write", LIMIT, async(t) => {
  const peer = await fakePeer(t, () => null)
  const conn = await DaemonConnection.open(peer.home)
  const pending = Array.from({ length: 8 }, (_, index) => conn.call({ type: "execute", request: send(fake, `pending ${index}`) }))
  await assert.rejects(conn.call({ type: "execute", request: send(fake, "ninth") }), failsWith(1, /nothing was sent/))
  const deadline = Date.now() + 5000
  while (peer.frames.length < 8 && Date.now() < deadline) await sleep(25)
  await sleep(100)
  assert.equal(peer.frames.length, 8)
  conn.close()
  for (const settled of await Promise.allSettled(pending)) {
    assert.equal(settled.status, "rejected")
    assert.ok(failsWith(3, /pending outcomes are unknown/)(settled.reason))
  }

  const bytes = await fakePeer(t, () => null)
  const large = await DaemonConnection.open(bytes.home)
  const body = "x".repeat(6 * 1_048_576)
  const sent = [large.call({ type: "execute", request: send(fake, body) }), large.call({ type: "execute", request: send(fake, body) })]
  await assert.rejects(large.call({ type: "execute", request: send(fake, body) }), failsWith(1, /nothing was sent/))
  const until = Date.now() + 10_000
  while (bytes.frames.length < 2 && Date.now() < until) await sleep(25)
  await sleep(100)
  assert.equal(bytes.frames.length, 2)
  large.close()
  for (const settled of await Promise.allSettled(sent)) assert.equal(settled.status, "rejected")
})

test("client rejects inconsistent observed and retained pages from a fake peer", LIMIT, async(t) => {
  const { mail, at, store } = await localStore(t)
  const ids: string[] = []
  for (const second of [1, 2, 3]) {
    const reply = mail.execute(send(store, `message ${second}`, [BOB, CAROL]), at(second))
    assert.ok(reply.result.op === "send")
    ids.push(reply.result.data.message.messageId)
  }
  const [first, second, third] = ids as [string, string, string]
  const answer = mail.execute({ ...send(store, "answer", [ALICE]), op: "reply", input: { actor: BOB, targets: [ALICE], body: "answer", priority: "normal",
    replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: first, audience: "sender" } }, at(4))
  assert.ok(answer.result.op === "reply")
  const query = (input: QueryV1): ApiCall => ({ type: "query", query: input })
  const base = { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: store.incarnation } as const

  const peekQuery: QueryV1 = { ...base, op: "peek", input: { actor: BOB, max: 2, latest: false, only: null, from: null, headersOnly: false, after: null } }
  const peek = mail.query(peekQuery, at(5))
  assert.ok(peek.op === "peek" && peek.data.next !== null && peek.data.remaining === 1)
  const firstKey: PageKeyV1 = { ...peek.data.next, messageId: first }
  const peekRows: [string, QueryV1, unknown, RegExp | null][] = [
    ["valid peek", peekQuery, peek, null],
    ["read receipt", peekQuery, variant(peek, (r) => { r.data.items[0]!.receipt.state = "read" }), /outside the requested mailbox selection/],
    ["not addressed", peekQuery, variant(peek, (r) => { r.data.items[0]!.message.recipients = r.data.items[0]!.message.recipients.filter((x) => x.teammateId !== BOB.teammateId) }), /outside the requested mailbox selection/],
    ["outside only", { ...peekQuery, input: { ...peekQuery.input, only: [second] } }, peek, /outside the requested mailbox selection/],
    ["outside from", { ...peekQuery, input: { ...peekQuery.input, from: CAROL } }, peek, /outside the requested mailbox selection/],
    ["reversed", peekQuery, variant(peek, (r) => { r.data.items.reverse(); r.data.next = { ...firstKey } }), /inconsistent page order/],
    ["behind cursor", { ...peekQuery, input: { ...peekQuery.input, after: peek.data.next } }, peek, /inconsistent page order/],
    ["next mismatch", peekQuery, variant(peek, (r) => { r.data.next = firstKey }), /inconsistent page order/],
    ["matching over unread", peekQuery, variant(peek, (r) => { r.data.matching = r.data.unread + 1 }), /inconsistent mailbox counts/],
    ["shown over matching", peekQuery, variant(peek, (r) => { r.data.remaining = r.data.matching }), /inconsistent mailbox counts/],
  ]
  await servedRows(t, peekRows)

  const inboxQuery = inbox(store, BOB)
  const counts = mail.query(inboxQuery, at(5))
  assert.ok(counts.op === "inbox")
  await served(t, query(inboxQuery), observedFrame(counts), null)
  await served(t, query(inboxQuery), observedFrame(variant(counts, (r) => { r.data.eligibleUnread = r.data.counts.unread + 1 })), /result: .*eligible unread exceeds stored unread/)

  const statusQuery: QueryV1 = { ...base, op: "status", input: { messageId: first, max: 10, afterPosition: null } }
  const status = mail.query(statusQuery, at(5))
  assert.ok(status.op === "status" && status.data.receipts.length === 2)
  const lastPosition = status.data.receipts[1]!.position
  const statusRows: [string, QueryV1, unknown, RegExp | null][] = [
    ["valid status", statusQuery, status, null],
    ["audience order", statusQuery, variant(status, (r) => { r.data.receipts.reverse() }), /audience order/],
    ["after position", { ...statusQuery, input: { ...statusQuery.input, afterPosition: status.data.receipts[0]!.position } }, status, /audience order/],
    ["next without remaining", statusQuery, variant(status, (r) => { r.data.nextPosition = lastPosition }), /inconsistent status continuation/],
    ["count overflow", statusQuery, variant(status, (r) => { r.data.remaining = 1; r.data.nextPosition = lastPosition }), /inconsistent status continuation/],
  ]
  await servedRows(t, statusRows)

  const threadQuery: QueryV1 = { ...base, op: "thread", input: { messageId: first, max: 10, headersOnly: false, after: null } }
  const thread = mail.query(threadQuery, at(5))
  assert.ok(thread.op === "thread" && thread.data.messages.length === 2)
  const threadRows: [string, QueryV1, unknown, RegExp | null][] = [
    ["valid thread", threadQuery, thread, null],
    ["foreign thread", threadQuery, variant(thread, (r) => { r.data.messages[1]!.threadId = third }), /message outside the thread/],
    ["foreign creator", threadQuery, variant(thread, (r) => { r.data.creatorSessionId = randomUUID() }), /message outside the thread/],
    ["reversed", threadQuery, variant(thread, (r) => { r.data.messages.reverse() }), /inconsistent page order/],
    ["behind cursor", { ...threadQuery, input: { ...threadQuery.input, after: { timestamp: at(9), seq: 0, messageId: first } } }, thread, /inconsistent page order/],
  ]
  await servedRows(t, threadRows)

  const consumed = mail.execute({ ...send(store, "unused"), op: "read", input: { actor: BOB, max: 10, latest: false, only: null, audit: null } }, at(6))
  assert.ok(consumed.result.op === "read" && consumed.result.data.items.length === 3)
  const lookup: ApiCall = { type: "lookup", incarnation: store.incarnation, requestId: randomUUID(), request: null }
  await served(t, lookup, observedFrame(consumed.result), null)
  await served(t, lookup, observedFrame(variant(consumed.result, (r) => { r.data.items.reverse() })), /result: INCOMPATIBLE_RESULT/)

  // A query's correlated error has a null request ID; a non-null one does not belong to it.
  await served(t, query(inboxQuery), (frame) => JSON.stringify({ v: 1, callId: frame["callId"], requestId: randomUUID(), incarnation: frame["incarnation"], outcome: "rejected", kind: "error", code: "BUSY" }), /error correlation/)
})

test("client validates streamed bodies before reporting success", LIMIT, async(t) => {
  const { db, mail, at, store } = await localStore(t)
  const reply = mail.execute(send(store, "placeholder"), at(1))
  assert.ok(reply.result.op === "send")
  const id = reply.result.data.message.messageId
  const body = seedLargeBody(db, id)
  const sha256 = createHash("sha256").update(body).digest("hex")
  const peekQuery = bodyRefsQuery(store.incarnation, BOB, id)
  const result = mail.query(peekQuery, at(2))
  assert.equal(result.kind, "body-refs")
  const metadataSha256 = createHash("sha256").update(canonicalJson(result)).digest("hex")
  const call: ApiCall = { type: "query", query: peekQuery }
  const stream = (chunks: (header: Record<string, unknown>) => Record<string, unknown>[], bodies: unknown = [{ messageId: id, bytes: body.length, sha256 }]) => (frame: Record<string, unknown>): string => {
    const header = { v: 1, callId: frame["callId"], requestId: null, incarnation: frame["incarnation"] }
    const streamId = "00000000-0000-4000-8000-0000000000aa"
    return [{ ...header, outcome: "observed", kind: "result-start", streamId, result, metadataSha256 },
      ...chunks(header).map((chunk) => ({ ...chunk, kind: "result-chunk", messageId: id, streamId: chunk["streamId"] ?? streamId })),
      { ...header, kind: "result-end", streamId, metadataSha256, bodies }].map((line) => JSON.stringify(line)).join("\n")
  }
  const chunksOf = (bytes: Buffer) => (header: Record<string, unknown>): Record<string, unknown>[] => chunkFrames(header, bytes)
  let received = 0
  await served(t, call, stream(chunksOf(body)), null, (_messageId, bytes) => { received += bytes.length })
  assert.equal(received, body.length)
  await served(t, call, stream(chunksOf(body)), /result-start$/)
  // 87 388 base64 characters are four past the 64 KiB chunk's encoding; refused before any decode.
  await served(t, call, stream((header) => [{ ...header, offset: 0, data: "A".repeat(87_388) }]), /chunk size/, () => undefined)
  await served(t, call, stream(chunksOf(Buffer.alloc(body.length, 0x79))), /body digest/, () => undefined)
  await served(t, call, stream(chunksOf(body), []), /result-end/, () => undefined)
  // A wrong offset, a wrong stream and an exhausted body set all fail before success is reported.
  await served(t, call, stream((header) => [{ ...header, offset: 1, data: body.subarray(0, 65_536).toString("base64") }]), /chunk$/, () => undefined)
  await served(t, call, stream((header) => [{ ...header, offset: 0, data: body.subarray(0, 65_536).toString("base64"), streamId: randomUUID() }]), /chunk$/, () => undefined)
  await served(t, call, stream((header) => [...chunksOf(body)(header), { ...header, offset: body.length, data: "eA==" }]), /extra chunk/, () => undefined)
  await served(t, call, stream((header) => [{ ...header, offset: 0, data: `${body.subarray(0, 65_535).toString("base64")}=` }]), /chunk$/, () => undefined)
  // Sequence faults: a missing interior chunk, a duplicated chunk and two swapped chunks each break the raw offset.
  const reshaped = (edit: (chunks: Record<string, unknown>[]) => Record<string, unknown>[]) =>
    (header: Record<string, unknown>): Record<string, unknown>[] => edit(chunksOf(body)(header))
  await served(t, call, stream(reshaped((chunks) => chunks.filter((_, index) => index !== 1))), /chunk$/, () => undefined)
  await served(t, call, stream(reshaped((chunks) => [chunks[0]!, ...chunks])), /chunk$/, () => undefined)
  await served(t, call, stream(reshaped(([first, second, third, ...rest]) => [first!, third!, second!, ...rest])), /chunk$/, () => undefined)
  // A complete body whose end frame is cut short fails as an invalid frame, never as success.
  const truncatedEnd = (frame: Record<string, unknown>): string => {
    const lines = stream(chunksOf(body))(frame).split("\n")
    const end = lines.pop() ?? assert.fail("stream has an end frame")
    return [...lines, end.slice(0, Math.floor(end.length / 2))].join("\n")
  }
  await served(t, call, truncatedEnd, /invalid daemon frame/, () => undefined)
  // A complete body with no end frame: silence leaves the outcome unknown; a closed peer reports the loss.
  const withoutEnd = (frame: Record<string, unknown>): string => stream(chunksOf(body))(frame).split("\n").slice(0, -1).join("\n")
  for (const close of [false, true]) {
    const peer = await startFakePeer(await peerHome(), withoutEnd)
    t.after(async() => { await peer.close() })
    const conn = await DaemonConnection.open(peer.home)
    let delivered = 0
    try {
      const pendingCall = conn.call(call, (_messageId, bytes) => { delivered += bytes.length })
      // Attach the expectation first: the closed peer rejects while this test still awaits its own close.
      const outcome = assert.rejects(pendingCall, failsWith(3, close ? /daemon connection closed; pending outcomes are unknown/ : /did not answer within 5000 ms; outcome unknown/))
      if (close) {
        for (const deadline = Date.now() + 5_000; delivered < body.length;) {
          assert.ok(Date.now() < deadline, "chunks delivered")
          await sleep(10)
        }
        await peer.close()
      }
      await outcome
      assert.equal(delivered, body.length, "every chunk reached the sink, yet success needs the end frame")
    } finally { conn.close() }
  }
})

/** Isolated private recovery home; nothing here starts a daemon or owner. */
async function recoveryHome(t: TestContext): Promise<{ store: RecoveryStore; home: string }> {
  const home = await mkdtemp(join(tmpdir(), "ttt-recovery-store-"))
  t.after(async() => { await rm(home, { recursive: true, force: true }) })
  return { store: await RecoveryStore.open(home), home }
}

type CliResult = { code: number; stdout: string; stderr: string }
function recoveryCli(home: string): (...args: string[]) => Promise<CliResult> {
  return async(...args) => {
    try {
      const result = await run(process.execPath, [BIN, "recover", ...args], { env: { ...process.env, TTT_HOME: home }, timeout: 30_000 })
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    } catch(error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }
    }
  }
}

function pending(incarnation = randomUUID(), body = "recovery body"): RequestV1 {
  return send({ incarnation, configRevision: "a".repeat(64) }, body)
}

test("publication writes exact canonical bytes with private modes and refuses unsafe records", LIMIT, async(t) => {
  const { store, home } = await recoveryHome(t)
  const request = pending()
  const saved = await store.publish(request)
  const folder = join(home, "recovery", request.incarnation)
  const path = join(folder, `${request.requestId}.json`)
  assert.equal(saved.text, canonicalJson(request))
  assert.equal(await readFile(path, "utf8"), saved.text)
  assert.equal(saved.text.includes("\n"), false)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.equal((await stat(folder)).mode & 0o777, 0o700)
  assert.equal((await stat(join(home, "recovery"))).mode & 0o777, 0o700)
  assert.deepEqual((await store.load(request.requestId, request.incarnation)).request, request)
  await store.confirm(saved)

  // A second publication of the same key never replaces the first; its staging evidence survives.
  await assert.rejects(store.publish({ ...request, input: { ...request.input, body: "other body" } }))
  assert.equal(await readFile(path, "utf8"), saved.text)
  assert.equal((await readdir(folder)).some((name) => name.includes(".tmp.")), true)

  // Remove is by exact reference and is harmless when repeated.
  await store.remove(recordRef(saved))
  await store.remove(recordRef(saved))
  assert.equal((await readdir(folder)).filter((name) => name.endsWith(".json")).length, 0)

  for (const variant of ["bytes", "symlink", "oversize"] as const) {
    const fresh = pending()
    const record = await store.publish(fresh)
    const file = join(home, "recovery", fresh.incarnation, `${fresh.requestId}.json`)
    if (variant === "bytes") await writeFile(file, `${record.text} `)
    if (variant === "symlink") {
      const target = join(home, "elsewhere.json")
      await writeFile(target, record.text)
      await rm(file)
      await symlink(target, file)
    }
    if (variant === "oversize") await writeFile(file, "x".repeat(REQUEST_LIMIT + 1))
    await assert.rejects(store.load(fresh.requestId, fresh.incarnation),
      variant === "oversize" ? /unexpected file type, mode or size/ : /invalid recovery record|ELOOP/)
    await assert.rejects(store.remove(recordRef(record)), /invalid recovery record|ELOOP|cannot|ENOENT/)
    assert.equal(await readFile(file, "utf8").then(() => true, () => false), true)
  }
})

test("staging names need a full UUID and listings stay bounded per page", LIMIT, async(t) => {
  const { store, home } = await recoveryHome(t)
  const first = await store.publish(pending())
  const folder = join(home, "recovery", first.request.incarnation)
  await writeFile(join(folder, `.${first.request.requestId}.tmp.not-a-uuid`), "garbage")
  await writeFile(join(folder, "unexpected-entry"), "garbage")
  const page = await store.list()
  assert.deepEqual(page.items.map(({ condition }) => condition).sort(), ["invalid", "invalid", "pending"].sort())
  assert.equal(page.next, null)

  // Page lengths of a full listing; every path appears once across pages and the last page ends the walk.
  const pages = async(s: RecoveryStore, max?: number): Promise<number[]> => {
    const lengths: number[] = []
    const seen = new Set<string>()
    let after: string | undefined
    for (;;) {
      const result = await s.list(after === undefined ? (max === undefined ? {} : { max }) : (max === undefined ? { after } : { after, max }))
      lengths.push(result.items.length)
      for (const { path } of result.items) {
        assert.ok(!seen.has(path), `path listed twice: ${path}`)
        seen.add(path)
      }
      if (result.next === null) return lengths
      after = result.next
    }
  }
  const small = await recoveryHome(t)
  const saved = []
  for (let index = 0; index < 51; index += 1) saved.push(await small.store.publish(pending()))
  assert.equal((await small.store.list({ max: 49 })).items.length, 49)
  assert.equal((await small.store.list({ max: 50 })).items.length, 50)
  assert.deepEqual(await pages(small.store), [50, 1])
  // Default page on homes holding exactly 50 and then 49 records: one page, no continuation.
  for (const expected of [50, 49]) {
    const last = saved.pop()
    assert.ok(last !== undefined)
    await small.store.remove(recordRef(last))
    const page = await small.store.list()
    assert.equal(page.items.length, expected)
    assert.equal(page.next, null)
  }
  const large = async(records: number): Promise<number[]> => {
    const { store: s } = await recoveryHome(t)
    for (let index = 0; index < records; index += 1) await s.publish(pending())
    return pages(s, 1000)
  }
  assert.deepEqual(await large(999), [999])
  assert.deepEqual(await large(1000), [1000])
  assert.deepEqual(await large(1001), [1000, 1])
})

test("stdin keeps a leading BOM and the same bytes reach publication and retry", LIMIT, async(t) => {
  const values = parseCommandArgs([], MESSAGE_OPTIONS).values
  const stream = Readable.from([Buffer.from("efbbbf6869", "hex")])
  const payload = await readMessagePayload(values, undefined, stream)
  assert.equal(payload.body, "\uFEFFhi")
  const probe = join(await recoveryHome(t).then(({ home }) => home), "bom.txt")
  await writeFile(probe, Buffer.from("efbbbf6869", "hex"))
  const fromFile = await readMessagePayload(parseCommandArgs(["--file", probe], MESSAGE_OPTIONS).values, undefined)
  assert.equal(fromFile.body, "\uFEFFhi")

  const { store } = await recoveryHome(t)
  const request = pending(randomUUID(), payload.body)
  const saved = await store.publish(request)
  assert.equal(saved.text, canonicalJson(request))
  assert.equal((JSON.parse(saved.text) as { input: { body: string } }).input.body, "\uFEFFhi")
  const frames: ApiCall[] = []
  const connection = { call: async(frame: ApiCall) => { frames.push(frame); return committed((frame as Extract<ApiCall, { type: "execute" }>).request, null, null) } } as unknown as DaemonConnection
  await retrySaved({ store, connection, output: new RecoveryOutput(sink().stream as never), saved })
  assert.equal(frames.length, 1)
  const sent = (frames[0] as Extract<ApiCall, { type: "execute" }>).request
  assert.equal(sent.op, "send")
  assert.equal(sent.input.body, "\uFEFFhi")
  assert.equal((await store.list()).items.length, 0)
  await assert.rejects(readMessagePayload(values, undefined, Readable.from([Buffer.from("c3280a", "hex")])), /not valid UTF-8/)
  await assert.rejects(readMessagePayload(values, undefined, Readable.from([Buffer.alloc(REQUEST_LIMIT + 1)])), /exceeds/)
})

function cancel(incarnation: string, previousRequestId: string | null): RequestV1 {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation, configRevision: "a".repeat(64),
    caller: { mode: "explicit" }, op: "cancel", input: { actor: ALICE, selection: { kind: "replace", replaceKey: "status" }, audit: null, previousRequestId } }
}

function committed(request: RequestV1, cursor: string | null, nextRequestId: string | null): ApiOutcome {
  return { kind: "result", outcome: "committed", requestId: request.requestId, incarnation: request.incarnation, nextRequestId,
    result: { resultVersion: 1, op: "cancel", kind: "snapshot", data: { actor: ALICE, items: [], cursor } } }
}

function sink(): { stream: NodeJS.WritableStream; text: () => string } {
  const chunks: string[] = []
  const stream = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk.toString("utf8")); done() } })
  return { stream, text: () => chunks.join("") }
}

/** Retries one saved envelope over a fresh real connection and returns its last delivered output line. */
async function retriedLine<T>(home: string, recovery: RecoveryStore, saved: Parameters<typeof retrySaved>[0]["saved"]): Promise<T> {
  const out = sink()
  const conn = await DaemonConnection.open(home)
  const output = new RecoveryOutput(out.stream as never)
  try { await retrySaved({ store: recovery, connection: conn, output, saved }) } finally {
    output.close()
    conn.close()
  }
  return JSON.parse(out.text().trim().split("\n").at(-1) ?? "") as T
}

/** A connection wrapper whose `sent` resolves once its execute frame has been written. */
function tapped(conn: DaemonConnection): { tap: DaemonConnection; sent: PromiseWithResolvers<undefined> } {
  const sent = Promise.withResolvers<undefined>()
  const tap = { call: (input: ApiCall, bodies?: BodySink): Promise<ApiOutcome> => {
    const answer = conn.call(input, bodies)
    if (input.type === "execute") sent.resolve(undefined)
    return answer
  } } as unknown as DaemonConnection
  return { tap, sent }
}

test("bulk retry follows local successors, keeps rivals and removes only delivered envelopes", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const incarnation = randomUUID()
  const root = await store.publish(cancel(incarnation, null))
  const child = await store.publish(cancel(incarnation, root.request.requestId))
  const calls: ApiCall[] = []
  const connection = {
    call: async(frame: ApiCall): Promise<ApiOutcome> => {
      calls.push(frame)
      const request = (frame as Extract<ApiCall, { type: "execute" }>).request
      return request.requestId === root.request.requestId ? committed(request, "page-1", child.request.requestId) : committed(request, null, null)
    },
  } as unknown as DaemonConnection
  const out = sink()
  await retrySaved({ store, connection, output: new RecoveryOutput(out.stream as never), saved: root })
  assert.equal(calls.length, 2)
  assert.equal(out.text().trim().split("\n").length, 2)
  assert.equal((await store.list()).items.length, 0)

  // Two local successors of one parent refuse before a second dispatch; both envelopes survive.
  const rivals = await recoveryHome(t)
  const root2 = await rivals.store.publish(cancel(incarnation, null))
  await rivals.store.publish(cancel(incarnation, root2.request.requestId))
  await rivals.store.publish(cancel(incarnation, root2.request.requestId))
  const rivalCalls: ApiCall[] = []
  const rivalConnection = { call: async(frame: ApiCall) => { rivalCalls.push(frame); return committed((frame as Extract<ApiCall, { type: "execute" }>).request, "more", null) } } as unknown as DaemonConnection
  await assert.rejects(retrySaved({ store: rivals.store, connection: rivalConnection, output: new RecoveryOutput(sink().stream as never), saved: root2 }),
    /multiple pending successors/)
  assert.equal(rivalCalls.length, 1)
  assert.equal((await rivals.store.list()).items.length, 3)

  // A local predecessor cycle refuses without dispatching or deleting anything.
  const cyclic = await recoveryHome(t)
  const b = cancel(incarnation, null)
  const a = cancel(incarnation, b.requestId)
  ;(b as Extract<RequestV1, { op: "cancel" }>).input.previousRequestId = a.requestId
  const savedA = await cyclic.store.publish(a)
  await cyclic.store.publish(b)
  const cycleCalls: ApiCall[] = []
  const cycleConnection = { call: async(frame: ApiCall) => { cycleCalls.push(frame); return committed((frame as Extract<ApiCall, { type: "execute" }>).request, null, null) } } as unknown as DaemonConnection
  await assert.rejects(retrySaved({ store: cyclic.store, connection: cycleConnection, output: new RecoveryOutput(sink().stream as never), saved: savedA }),
    /form a cycle/)
  assert.equal(cycleCalls.length, 0)
  assert.equal((await cyclic.store.list()).items.length, 2)
})

test("a committed successor without a local envelope is shown and never re-executed", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const incarnation = randomUUID()
  const messageIds = Array.from({ length: 200 }, (_, index) => `ttt-20261001-000000-${index.toString(16).padStart(8, "0")}`)
  const root = await store.publish({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation,
    configRevision: "a".repeat(64), caller: { mode: "explicit" }, op: "cancel",
    input: { actor: ALICE, selection: { kind: "ids", messageIds }, audit: null, previousRequestId: null } })
  const childId = randomUUID()
  const calls: string[] = []
  const connection = {
    call: async(frame: ApiCall): Promise<ApiOutcome> => {
      calls.push(frame.type)
      if (frame.type === "lookup") {
        assert.equal(frame.requestId, childId)
        return { kind: "result", outcome: "observed", requestId: childId, incarnation, nextRequestId: null,
          result: { resultVersion: 1, op: "cancel", kind: "snapshot", data: { actor: ALICE, items: [], cursor: null } } }
      }
      assert.equal(frame.type, "execute")
      if (frame.request.op !== "cancel" || frame.request.input.selection.kind !== "ids") throw new Error("unexpected request")
      assert.equal(frame.request.input.selection.messageIds.length, 200)
      return committed(frame.request, "page-1", childId)
    },
  } as unknown as DaemonConnection
  const out = sink()
  await retrySaved({ store, connection, output: new RecoveryOutput(out.stream as never), saved: root })
  assert.deepEqual(calls, ["execute", "lookup"])
  assert.equal(out.text().trim().split("\n").length, 2)
  assert.equal((await store.list()).items.length, 0)
})

test("recover list/show/retry keep local records and never start a daemon for list or an unknown retry", LIMIT, async(t) => {
  const { store, home } = await recoveryHome(t)
  const first = await store.publish(pending())
  const second = await store.publish(pending())
  const cli = recoveryCli(home)
  const listed = await cli("list")
  assert.equal(listed.code, 0, listed.stderr)
  const page = JSON.parse(listed.stdout) as { items: { requestId: string }[]; next: string | null }
  assert.deepEqual(page.items.map(({ requestId }) => requestId).sort(), [first.request.requestId, second.request.requestId].sort())
  assert.equal(page.next, null)
  const limited = await cli("list", "--max", "1")
  const single = JSON.parse(limited.stdout) as { items: unknown[]; next: string | null }
  assert.equal(single.items.length, 1)
  assert.ok(single.next !== null)
  const rest = await cli("list", "--after", single.next)
  assert.equal((JSON.parse(rest.stdout) as { items: unknown[] }).items.length, 1)

  const shown = await cli("show", first.request.requestId)
  assert.equal(shown.code, 0, shown.stderr)
  const view = JSON.parse(shown.stdout) as { local: { kind: string }; server: { kind: string } }
  assert.equal(view.local.kind, "pending")
  assert.equal(view.server.kind, "unavailable")
  const absent = await cli("show", "00000000-0000-4000-8000-00000000dead")
  assert.equal(absent.code, 0, absent.stderr)
  assert.equal((JSON.parse(absent.stdout) as { local: { kind: string } }).local.kind, "absent")

  const unknown = await cli("retry", "00000000-0000-4000-8000-00000000beef")
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /no valid local envelope/)
  // list/show/unknown-retry create no daemon state.
  for (const name of ["run", "ttt.sqlite", "owner.db"]) {
    await assert.rejects(lstat(join(home, name)), { code: "ENOENT" })
  }
  assert.equal((await store.list()).items.length, 2)
})

test("recover CLI shows retained/absent dispositions and replays an exact envelope against a real daemon", LIMIT, async(t) => {
  const store0 = await daemon(t)
  const recovery = await RecoveryStore.open(store0.home)
  const cli = recoveryCli(store0.home)
  const snapshot = (): string => {
    const db = new DatabaseSync(join(store0.home, "ttt.sqlite"), { readOnly: true })
    try {
      const meta = db.prepare("select write_count from store_meta where id = 1").get()
      const receipts = db.prepare("select * from receipts order by rowid").all()
      const results = db.prepare("select request_id, op, request, result from operation_results order by rowid").all()
      return JSON.stringify({ meta, receipts, results })
    } finally { db.close() }
  }
  const connection = await DaemonConnection.open(store0.home)
  const read: RequestV1 = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store0.incarnation,
    configRevision: store0.configRevision, caller: { mode: "explicit" }, op: "read",
    input: { actor: CAROL, max: 10, latest: false, only: null, audit: null } }
  try {
    const sent = await connection.call({ type: "execute", request: send(store0, "baseline mail") })
    assert.equal(sent.kind, "result")
    const committedRead = await connection.call({ type: "execute", request: read })
    assert.equal(committedRead.kind, "result")
    assert.equal(committedRead.outcome, "committed")
  } finally { connection.close() }
  // Baseline after one committed send and one consuming EMPTY read: show and replay must not change it.
  const before = snapshot()
  const unrelated = await recovery.publish(pending())

  const shown = await cli("show", read.requestId)
  assert.equal(shown.code, 0, shown.stderr)
  const view = JSON.parse(shown.stdout) as { local: { kind: string }; server: { kind: string; empty?: boolean } }
  assert.equal(view.local.kind, "absent")
  assert.equal(view.server.kind, "retained")
  assert.equal(view.server.empty, true)
  const absent = await cli("show", "00000000-0000-4000-8000-00000000cafe")
  assert.equal((JSON.parse(absent.stdout) as { server: { kind: string } }).server.kind, "absent")
  assert.equal(snapshot(), before, "show never changes receipts, results or write_count")

  // A retained result is still visible after its local envelope is gone.
  const saved = await recovery.publish(read)
  await recovery.remove(recordRef(saved))
  const shownAgain = await cli("show", read.requestId)
  assert.equal((JSON.parse(shownAgain.stdout) as { local: { kind: string } }).local.kind, "absent")
  assert.equal((JSON.parse(shownAgain.stdout) as { server: { kind: string } }).server.kind, "retained")

  // Retry with the exact envelope replays the same key, prints a validated result and removes only that file.
  await recovery.publish(read)
  const retried = await cli("retry", read.requestId)
  assert.equal(retried.code, 0, retried.stderr)
  const lines = retried.stdout.trim().split("\n")
  assert.equal(lines.length, 1)
  const outcome = JSON.parse(lines[0] ?? "{}") as { kind: string; outcome?: string }
  assert.equal(outcome.kind, "result")
  assert.equal(outcome.outcome, "replay")
  const remaining = (await recovery.list()).items
  assert.equal(remaining.length, 1, "retry removes only the selected envelope")
  assert.equal(remaining[0]?.requestId, unrelated.request.requestId)
  assert.equal(snapshot(), before, "replay adds no new receipts, results or write_count")
  const socket = await lstat(join(store0.home, "run", "ttt.sock"))
  assert.equal(socket.isSocket(), true, "the owned daemon's socket is present, not a stale file")
  const leftovers = await readdir(join(store0.home, "recovery")).then(() => true, () => false)
  assert.equal(leftovers, true)
})

/** Read-only view of the facts a lost consuming read must preserve; the daemon keeps running. */
function observe(home: string, requestId: string): { threads: unknown[]; messages: unknown[]; sequences: unknown[]; autoincrement: unknown[]; audience: unknown[]; receipts: unknown[]; result: string | null; pins: unknown[]; results: number; writeCount: number } {
  const reader = openReader(join(home, "ttt.sqlite"))
  try {
    // One read transaction, so every fact comes from the same snapshot. Literal SQL keeps the oracle independent.
    return reader.read((tx) => {
      // node:sqlite rows have a null prototype; plain copies compare with ordinary object literals.
      const plain = (rows: object[]): unknown[] => rows.map((item) => ({ ...item }))
      const count = (query: ReturnType<typeof sql>): number => {
        const found = tx.get<{ n: number }>(query)
        assert.ok(found !== undefined)
        return found.n
      }
      return {
        threads: plain(tx.all(sql`select id, creator_session_id from threads order by id`)),
        messages: plain(tx.all(sql`select id, sender_id, body_sha256 from messages order by store_seq`)),
        sequences: plain(tx.all(sql`select teammate_id, next_seq from mailbox_sequences order by teammate_id`)),
        autoincrement: plain(tx.all(sql`select name, seq from sqlite_sequence order by name`)),
        audience: plain(tx.all(sql`select message_id, position, teammate_id from message_recipients order by message_id, position`)),
        receipts: plain(tx.all(sql`select message_id, recipient_id, state, read_at, acked_at from receipts order by message_id, recipient_id`)),
        result: tx.get<{ result: string }>(sql`select result from operation_results where request_id = ${requestId}`)?.result ?? null,
        pins: plain(tx.all(sql`select position, message_id from operation_result_bodies where request_id = ${requestId} order by position`)),
        results: count(sql`select count(*) as n from operation_results`),
        writeCount: count(sql`select write_count as n from store_meta where id = 1`),
      }
    })
  } finally { reader.close() }
}

const BODIES: [string, Buffer<ArrayBuffer>][] = [
  // A two-byte scalar starts at the last byte of the first 64 KiB chunk, so decoding must span the boundary.
  ["8 MiB + 1 with a scalar across the first chunk boundary", Buffer.concat([Buffer.from(`${"x".repeat(65_535)}é`), Buffer.alloc(8 * 1_048_576 + 1 - 65_537, 0x79)])],
  // 2 MiB raw, but JSON escaping makes it 12 MiB, so the read must still use a body reference.
  ["2 MiB of control characters that escape past the result frame", Buffer.from("\u0001".repeat(2 * 1_048_576))],
]

for (const [name, body] of BODIES) {
  test(`a consuming read whose output is lost after commit replays its exact stream after new mail, ACK and restart: ${name}`, LIMIT, async(t) => {
    let messageId = ""
    const store0 = await daemon(t, (db) => {
      const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
      const sent = mail.execute(send({ incarnation: db.incarnation, configRevision: "a".repeat(64) }, "placeholder", [BOB, CAROL]), NOW)
      assert.ok(sent.result.op === "send")
      messageId = sent.result.data.message.messageId
      seedLargeBody(db, messageId, body)
    })
    const recovery = await RecoveryStore.open(store0.home)
    const read: RequestV1 = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store0.incarnation,
      configRevision: store0.configRevision, caller: { mode: "explicit" }, op: "read", input: { actor: BOB, max: 10, latest: false, only: null, audit: null } }

    // Lost output: stdout fails on the first body record, after the daemon has committed and started the stream.
    const lost = await DaemonConnection.open(store0.home)
    const closedStdout = new RecoveryOutput(new Writable({ write(_chunk, _encoding, done) { done(new Error("stdout closed")) } }))
    try {
      await assert.rejects(executeDurably({ store: recovery, connection: lost, output: closedStdout, request: read }), failsWith(3, /outcome\/output unresolved; recovery record .* retained/))
    } finally {
      closedStdout.close()
      lost.close()
    }

    const cut = observe(store0.home, read.requestId)
    assert.ok(cut.result !== null, "the read committed its retained result")
    assert.equal((JSON.parse(cut.result) as { kind: string }).kind, "body-refs")
    assert.deepEqual(cut.pins, [{ position: 0, message_id: messageId }], "the retained result pins the immutable body")
    const state = (recipient: string): unknown => (cut.receipts as { message_id: string; recipient_id: string; state: string }[])
      .find((row) => row.message_id === messageId && row.recipient_id === recipient)?.state
    assert.equal(state(BOB.teammateId), "read", "only the selected recipient changed")
    assert.equal(state(CAROL.teammateId), "unread", "the sibling recipient stays unread")
    const pending = (await recovery.list()).items
    assert.deepEqual(pending.map((item) => [item.condition, item.requestId]), [["pending", read.requestId]], "lost output keeps the exact envelope")
    assert.equal(await readFile(join(store0.home, "recovery", read.incarnation, `${read.requestId}.json`), "utf8"), canonicalJson(read))

    // Later mail, a newer read with a new key, an ACK of the lost message, then a daemon restart.
    const later = await DaemonConnection.open(store0.home)
    try {
      const newer = send(store0, "later mail")
      assert.equal((await later.call({ type: "execute", request: newer })).kind, "result")
      const second = await later.call({ type: "execute", request: { ...read, requestId: randomUUID() } })
      assert.ok(second.kind === "result" && second.outcome === "committed")
      const items = (second.result as { data: { items: { message: { messageId: string } }[] } }).data.items
      assert.equal(items.length, 1)
      assert.notEqual(items[0]?.message.messageId, messageId, "a newer key consumes only the newer mail")
      const ack = await later.call({ type: "execute", request: { ...read, requestId: randomUUID(), op: "ack", input: { actor: BOB, messageId, note: null, audit: null } } })
      assert.ok(ack.kind === "result" && ack.outcome === "committed")
    } finally { later.close() }
    await store0.restart()
    const before = observe(store0.home, read.requestId)

    // Exact retry from the saved envelope: original metadata, reassembled body bytes and no new effects.
    const saved = await recovery.select(read.requestId, read.incarnation)
    assert.ok(saved !== null)
    const out = sink()
    const retried = await DaemonConnection.open(store0.home)
    const retriedOutput = new RecoveryOutput(out.stream as never)
    try { await retrySaved({ store: recovery, connection: retried, output: retriedOutput, saved }) } finally {
      retriedOutput.close()
      retried.close()
    }
    const lines = out.text().trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    const final = lines.at(-1) as { kind: string; outcome: string; requestId: string; result: unknown }
    assert.equal(final.kind, "result")
    assert.equal(final.outcome, "replay")
    assert.equal(final.requestId, read.requestId)
    assert.equal(canonicalJson(final.result), cut.result, "replay returns the stored historical result text")
    const receipt = (final.result as { data: { items: { receipt: { state: string } }[] } }).data.items[0]?.receipt
    assert.equal(receipt?.state, "read", "historical read-time facts, not the later ACK")
    const chunks = lines.slice(0, -1).map((line) => {
      assert.equal(line["kind"], "body-chunk")
      assert.equal(line["messageId"], messageId)
      return Buffer.from(line["data"] as string, "base64")
    })
    const rebuilt = Buffer.concat(chunks)
    assert.equal(rebuilt.length, body.length)
    assert.equal(createHash("sha256").update(rebuilt).digest("hex"), createHash("sha256").update(body).digest("hex"))
    if (body[65_535] === 0xc3) assert.equal(chunks[0]?.at(-1), 0xc3, "the first chunk ends inside the two-byte scalar")
    assert.deepEqual(observe(store0.home, read.requestId), before, "retry adds no result, receipt change or write count")
    assert.equal((await recovery.list()).items.length, 0, "the envelope is removed only after the validated stream and output")
  })
}

test("writer death at a held COMMIT with a queued request loses neither key; restart retries each once", LIMIT, async(t) => {
  const store0 = await daemon(t, undefined, "hold-writer-commit")
  const recovery = await RecoveryStore.open(store0.home)
  const before = observe(store0.home, randomUUID())
  const held = send(store0, "held at its COMMIT")
  const queued = send(store0, "queued behind the held writer", [CAROL])
  const first = await DaemonConnection.open(store0.home)
  const second = await DaemonConnection.open(store0.home)
  const observer = await DaemonConnection.open(store0.home)
  const outputs = [new RecoveryOutput(sink().stream as never), new RecoveryOutput(sink().stream as never)] as const
  try {
    const heldCall = executeDurably({ store: recovery, connection: first, output: outputs[0], request: held })
    heldCall.catch(() => undefined)
    let rows = await traced(store0.trace, (row) => row.event === "writer-commit-held")
    assert.equal(probeOwnership(store0.home), "held", "ownership stays held while the COMMIT is blocked")
    // The queued key is published like executeDurably does, then sent. A query on the SAME socket follows it:
    // the dispatcher parses one socket's frames in order, so the query answer proves the execute frame was
    // already admitted (a refusal would answer the execute call itself instead of leaving it pending).
    await recovery.publish(queued)
    const queuedCall = second.call({ type: "execute", request: queued })
    queuedCall.catch(() => undefined)
    const fence = await second.call({ type: "query", query: inbox(store0, CAROL) })
    assert.ok(fence.kind === "result", "same-socket query answered after the queued execute frame")
    let settled = false
    queuedCall.then(() => { settled = true }, () => { settled = true })
    await sleep(0)
    assert.equal(settled, false, "the queued execute is admitted and waiting behind the held writer")
    // Reader and control paths stay available while the writer holds its transaction.
    const status = await run(process.execPath, [BIN, "daemon", "status"], { env: store0.env, timeout: 5000 })
    assert.equal((JSON.parse(status.stdout) as { state: string }).state, "ready")
    const unread = await observer.call({ type: "query", query: inbox(store0, BOB) })
    assert.ok(unread.kind === "result")
    const candidate = rows.find((row) => row.event === "process-start" && row.mode === "--ttt-candidate")
    assert.ok(candidate !== undefined)
    process.kill(candidate.pid, "SIGUSR2")
    await assert.rejects(heldCall, failsWith(3, /outcome\/output unresolved; recovery record .* retained/))
    await assert.rejects(queuedCall, (error) => error instanceof CliError && error.exitCode === 3, "the admitted queued call has an unknown outcome")
    rows = await traced(store0.trace, (row) => row.event === "process-exit" && row.pid === candidate.pid)
    const exited = rows.filter((row) => row.pid === candidate.pid && row.event === "worker-exit")
    assert.deepEqual(exited.map((row) => row.role).sort(), ["reader", "reader", "writer"], "every worker exits")
    const end = rows.find((row) => row.event === "process-exit" && row.pid === candidate.pid)
    assert.ok(end !== undefined && exited.every((row) => row.at <= end.at), "workers exit before the owner process")
  } finally {
    for (const output of outputs) output.close()
    for (const conn of [first, second, observer]) conn.close()
  }
  for (const deadline = Date.now() + 5000; probeOwnership(store0.home) === "held" && Date.now() < deadline;) await sleep(25)
  assert.equal(probeOwnership(store0.home), "available", "ownership ends after the owner process stops")
  const cut = observe(store0.home, held.requestId)
  assert.deepEqual(cut, before, "the held transaction rolled back: no thread, message, audience, receipt, sequence, result or write count")
  assert.equal(before.messages.length, 0)
  assert.equal(observe(store0.home, queued.requestId).result, null)
  assert.deepEqual((await recovery.list()).items.map((item) => item.requestId).sort(), [held.requestId, queued.requestId].sort())

  await store0.restart()
  const restarted = (await readFile(store0.trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as TraceRow)
  const owners = restarted.filter((row) => row.event === "process-start" && row.mode === "--ttt-candidate")
  assert.equal(owners.length, 2)
  const writers = restarted.filter((row) => row.event === "worker-start" && row.role === "writer" && row.pid === owners[1]?.pid)
  assert.equal(writers.length, 1, "the restarted owner runs one writer")
  const delivered = new Map<string, string>()
  for (const [request, recipient] of [[held, BOB], [queued, CAROL]] as const) {
    const saved = await recovery.select(request.requestId, request.incarnation)
    assert.ok(saved !== null)
    const final = await retriedLine<{ outcome: string; requestId: string; result: { data: { message: { messageId: string } } } }>(store0.home, recovery, saved)
    assert.deepEqual([final.outcome, final.requestId], ["committed", request.requestId], "an absent result executes once under its saved key")
    delivered.set(final.result.data.message.messageId, recipient.teammateId)
  }
  const done = observe(store0.home, held.requestId)
  assert.equal(done.results, before.results + 2)
  assert.equal(done.writeCount, before.writeCount + 2)
  assert.equal(done.messages.length, 2)
  const expected = [...delivered].map(([message_id, recipient_id]) => ({ message_id, recipient_id })).sort((a, b) => a.message_id.localeCompare(b.message_id))
  assert.deepEqual((done.audience as { message_id: string; teammate_id: string }[]).map((row) => ({ message_id: row.message_id, recipient_id: row.teammate_id })), expected,
    "each saved key reached its own recipient: held to Bob, queued to Carol")
  assert.deepEqual((done.receipts as { message_id: string; recipient_id: string; state: string }[]).map((row) => ({ message_id: row.message_id, recipient_id: row.recipient_id })), expected)
  assert.deepEqual((done.receipts as { state: string }[]).map((row) => row.state), ["unread", "unread"])
  const again = await DaemonConnection.open(store0.home)
  try {
    for (const request of [held, queued]) {
      const replay = await again.call({ type: "execute", request })
      assert.ok(replay.kind === "result" && replay.outcome === "replay")
    }
  } finally { again.close() }
  assert.deepEqual(observe(store0.home, held.requestId), done, "same-key replay adds nothing")
  assert.equal((await recovery.list()).items.length, 0)
})

/** A daemon whose Bob mailbox holds one unread message with an 8 MiB + 1 byte body. */
async function largeBodyDaemon(t: TestContext, faults: string): Promise<{ store0: Awaited<ReturnType<typeof daemon>>; messageId: string; body: Buffer }> {
  let messageId = ""
  let body: Buffer = Buffer.alloc(0)
  const store0 = await daemon(t, (db) => {
    const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
    const sent = mail.execute(send({ incarnation: db.incarnation, configRevision: "a".repeat(64) }, "placeholder"), NOW)
    assert.ok(sent.result.op === "send")
    messageId = sent.result.data.message.messageId
    body = seedLargeBody(db, messageId)
  }, faults)
  return { store0, messageId, body }
}

test("reader death during an active stream drains the admitted writer before ownership ends; the saved key replays", LIMIT, async(t) => {
  const { store0, messageId, body } = await largeBodyDaemon(t, "hold-writer-commit,kill-reader,hold-reader-chunk")
  const recovery = await RecoveryStore.open(store0.home)
  const before = observe(store0.home, randomUUID())
  const held = send(store0, "admitted while a reader dies")
  const writerConn = await DaemonConnection.open(store0.home)
  const streamConn = await DaemonConnection.open(store0.home)
  const output = new RecoveryOutput(sink().stream as never)
  let chunks = 0
  try {
    const heldCall = executeDurably({ store: recovery, connection: writerConn, output, request: held })
    heldCall.catch(() => undefined)
    let rows = await traced(store0.trace, (row) => row.event === "writer-commit-held")
    // A real body-reference stream: its first chunk job blocks inside the reader that received it.
    const streamCall = streamConn.call({ type: "query", query: bodyRefsQuery(store0.incarnation, BOB, messageId) }, () => { chunks++ })
    streamCall.catch(() => undefined)
    // A stream failure before the hold ends this wait at once instead of at the trace deadline.
    rows = await Promise.race([traced(store0.trace, (row) => row.event === "reader-chunk-held"),
      streamCall.then(() => { throw new Error("stream finished before its chunk job was held") })])
    const chunk = rows.find((row) => row.event === "reader-chunk-held") as TraceRow & { threadId: number; messageId: string; offset: number; streamId: string }
    assert.deepEqual([chunk.messageId, chunk.offset], [messageId, 0], "the held job is this stream's first chunk")
    assert.equal(rows.filter((row) => row.event === "reader-chunk-held").length, 1)
    const status = await run(process.execPath, [BIN, "daemon", "status"], { env: store0.env, timeout: 5000 })
    assert.equal((JSON.parse(status.stdout) as { state: string }).state, "ready", "control answers during the held write and active stream")
    const owner = rows.find((row) => row.event === "process-start" && row.mode === "--ttt-candidate")
    assert.ok(owner !== undefined)
    process.kill(owner.pid, "SIGUSR2")
    rows = await traced(store0.trace, (row) => row.event === "worker-kill" && row.role === "reader")
    const kill = rows.find((row) => row.event === "worker-kill") as TraceRow & { id: number }
    assert.equal(kill.id, chunk.threadId, "SIGUSR2 terminated the reader running the held chunk job")
    await assert.rejects(streamCall, (error) => error instanceof CliError && error.exitCode === 3, "the interrupted stream reports an unknown outcome")
    assert.equal(chunks, 0, "no chunk was delivered before its reader died")
    await assert.rejects(heldCall, failsWith(3, /outcome\/output unresolved; recovery record .* retained/))

    // The writer still holds its admitted transaction: ownership stays held, a competing starter is refused
    // and the snapshot shows no result yet.
    assert.equal(probeOwnership(store0.home), "held")
    await assert.rejects(run(process.execPath, [BIN, "--ttt-candidate", store0.home, randomUUID(), store0.configRevision], { env: store0.env, timeout: 5000 }),
      (error) => (error as { code?: unknown }).code === 75, "a competing owner exits busy while the old owner drains")
    const draining = observe(store0.home, held.requestId)
    assert.equal(draining.result, null)
    assert.deepEqual(draining.messages, before.messages)

    // Let the admitted COMMIT finish, then require every worker exit before the owner exits.
    await writeFile(`${store0.trace}.release`, "")
    rows = await traced(store0.trace, (row) => row.event === "process-exit" && row.pid === owner.pid)
    const mine = rows.filter((row) => row.pid === owner.pid)
    const released = mine.find((row) => row.event === "writer-commit-released")
    const exits = mine.filter((row) => row.event === "worker-exit")
    const end = mine.find((row) => row.event === "process-exit")
    assert.ok(released !== undefined && end !== undefined)
    assert.deepEqual(exits.map((row) => row.role).sort(), ["reader", "reader", "writer"], "every worker exits")
    const writerExit = exits.find((row) => row.role === "writer")
    assert.ok(writerExit !== undefined && released.at <= writerExit.at, "the writer commits before it exits")
    assert.ok(exits.every((row) => row.at <= end.at), "workers exit before the owner process")
    const killedExit = exits.find((row) => row.role === "reader" && (row as TraceRow & { id: number }).id === chunk.threadId)
    assert.ok(killedExit !== undefined && killedExit.at >= kill.at, "the held reader exits after its kill, not before")
  } finally {
    output.close()
    writerConn.close()
    streamConn.close()
  }
  for (const deadline = Date.now() + 5000; probeOwnership(store0.home) === "held" && Date.now() < deadline;) await sleep(25)
  assert.equal(probeOwnership(store0.home), "available", "ownership ends after the drained owner exits")
  const committed = observe(store0.home, held.requestId)
  assert.ok(committed.result !== null, "the admitted write committed durably during the drain")
  assert.equal(committed.results, before.results + 1)
  assert.equal(committed.writeCount, before.writeCount + 1)
  assert.equal(committed.messages.length, before.messages.length + 1)
  assert.deepEqual((await recovery.list()).items.map((item) => item.requestId), [held.requestId], "the unresolved envelope stays")

  await store0.restart()
  const saved = await recovery.select(held.requestId, held.incarnation)
  assert.ok(saved !== null)
  const out = sink()
  const conn = await DaemonConnection.open(store0.home)
  const retriedOutput = new RecoveryOutput(out.stream as never)
  try {
    await retrySaved({ store: recovery, connection: conn, output: retriedOutput, saved })
    const final = JSON.parse(out.text().trim().split("\n").at(-1) ?? "") as { outcome: string; requestId: string; result: unknown }
    assert.deepEqual([final.outcome, final.requestId], ["replay", held.requestId], "the saved key replays its committed result")
    assert.equal(canonicalJson(final.result), committed.result)
    // The same query now streams completely on the restarted owner.
    const parts: Buffer[] = []
    const again = await conn.call({ type: "query", query: bodyRefsQuery(store0.incarnation, BOB, messageId) }, (_id, bytes) => { parts.push(Buffer.from(bytes)) })
    assert.equal(again.kind, "result")
    const rebuilt = Buffer.concat(parts)
    assert.equal(rebuilt.length, body.length)
    assert.equal(createHash("sha256").update(rebuilt).digest("hex"), createHash("sha256").update(body).digest("hex"))
  } finally {
    retriedOutput.close()
    conn.close()
  }
  assert.deepEqual(observe(store0.home, held.requestId), committed, "replay and observation add nothing")
  assert.equal((await recovery.list()).items.length, 0)
})

test("stop while a peer's committed read output is blocked drains the queued mutation, ends the peer and keeps both keys recoverable", LIMIT, async(t) => {
  const { store0, messageId, body } = await largeBodyDaemon(t, "hold-writer-commit,observe-output")
  const recovery = await RecoveryStore.open(store0.home)
  const before = observe(store0.home, randomUUID())
  const read: RequestV1 = { ...send(store0, "unused"), op: "read", input: { actor: BOB, max: 10, latest: false, only: null, audit: null } }
  const queued = send(store0, "queued behind the blocked read", [CAROL])
  const readEnvelope = await recovery.publish(read)
  await recovery.publish(queued)
  const status = JSON.parse((await run(process.execPath, [BIN, "daemon", "status"], { env: store0.env, timeout: 5000 })).stdout) as { instanceId: string }

  // A raw peer submits the consuming read and never reads: its committed stream cannot complete.
  // Explicitly paused before any data listener, so it stays paused until the owner has exited.
  const blocked = createConnection(socketPath(store0.home))
  blocked.pause()
  // Terminal handling is registered at creation, so an early error or close cannot strand the later wait.
  const closed = new Promise<void>((resolve) => { blocked.once("close", () => { resolve() }) })
  blocked.on("error", () => undefined)
  const received: Buffer[] = []
  const second = await DaemonConnection.open(store0.home)
  const control = createConnection(socketPath(store0.home))
  const controlLines: string[] = []
  let controlTail = ""
  control.setEncoding("utf8")
  control.on("data", (chunk: string) => {
    const lines = (controlTail + chunk).split("\n")
    controlTail = lines.pop() ?? ""
    controlLines.push(...lines)
  })
  control.on("error", () => undefined)
  try {
    blocked.write(`${canonicalJson({ ...read, callId: randomUUID() })}\n`)
    let rows = await traced(store0.trace, (row) => row.event === "writer-commit-held")
    const owner = rows.find((row) => row.event === "process-start" && row.mode === "--ttt-candidate")
    assert.ok(owner !== undefined)
    // The second mutation is admitted behind the held read: a later frame on its socket is answered.
    const queuedCall = second.call({ type: "execute", request: queued })
    queuedCall.catch(() => undefined)
    const fence = await second.call({ type: "query", query: inbox(store0, CAROL) })
    assert.equal(fence.kind, "result")
    // Release the read's COMMIT once; the queued mutation then holds its own COMMIT.
    await writeFile(`${store0.trace}.release`, "")
    for (const deadline = Date.now() + 10_000; ;) {
      rows = await traced(store0.trace, (row) => row.event === "writer-commit-released")
      if (rows.filter((row) => row.event === "writer-commit-held").length === 2) break
      assert.ok(Date.now() < deadline, "the queued mutation reached its own COMMIT")
      await sleep(25)
    }
    const cut = observe(store0.home, read.requestId)
    assert.ok(cut.result !== null, "the blocked read committed before stop")
    assert.equal(cut.results, before.results + 1, "the queued mutation has not committed yet")
    // Positive backpressure: a result-chunk write for this read returned false and its callback is still pending.
    rows = await traced(store0.trace, (row) => row.event === "socket-write-blocked" && (row as TraceRow & { requestId?: string }).requestId === read.requestId)
    const writes = rows.filter((row) => row.event === "socket-write-blocked") as (TraceRow & { socket: number; requestId: string; offset: number; writableLength: number })[]
    assert.equal(writes.length, 1, "exactly one socket blocked on result chunks")
    const blockedWrite = writes[0]!
    assert.ok(blockedWrite.writableLength > 0, "the daemon socket holds buffered unsent bytes")
    const flushed = (row: TraceRow): boolean => row.event === "socket-write-flushed" && (row as TraceRow & { socket: number }).socket === blockedWrite.socket
    assert.ok(!(await traced(store0.trace, () => true)).some(flushed), "the blocked write is outstanding before stop is sent")

    // Stop arrives while the read output is blocked and the queued mutation holds its COMMIT.
    const stopCall = randomUUID()
    control.write(`${canonicalJson({ v: 1, callId: stopCall, op: "stop", instanceId: status.instanceId })}\n`)
    for (const deadline = Date.now() + 5000; controlLines.length === 0;) {
      assert.ok(Date.now() < deadline, "stop was answered")
      await sleep(25)
    }
    const accepted = JSON.parse(controlLines[0] ?? "") as { kind: string; state: string; instanceId: string }
    assert.deepEqual([accepted.kind, accepted.state, accepted.instanceId], ["stop", "draining", status.instanceId])
    assert.equal(probeOwnership(store0.home), "held", "the draining owner keeps ownership")
    await assert.rejects(run(process.execPath, [BIN, "--ttt-candidate", store0.home, randomUUID(), store0.configRevision], { env: store0.env, timeout: 5000 }),
      (error) => (error as { code?: unknown }).code === 75, "a competing owner exits busy while the old owner drains")
    assert.equal(observe(store0.home, queued.requestId).result, null, "the held mutation is still uncommitted")

    await writeFile(`${store0.trace}.release`, "")
    const answered = await queuedCall
    assert.ok(answered.kind === "result" && answered.outcome === "committed", "the admitted mutation commits and answers during the drain")
    rows = await traced(store0.trace, (row) => row.event === "process-exit" && row.pid === owner.pid, 15_000)
    const mine = rows.filter((row) => row.pid === owner.pid)
    const end = mine.find((row) => row.event === "process-exit") as TraceRow & { code: number }
    const exits = mine.filter((row) => row.event === "worker-exit")
    const lastRelease = mine.filter((row) => row.event === "writer-commit-released").at(-1)
    assert.deepEqual(exits.map((row) => row.role).sort(), ["reader", "reader", "writer"], "every worker exits")
    assert.ok(exits.every((row) => row.at <= end.at), "workers exit before the owner process")
    const writerExit = exits.find((row) => row.role === "writer")
    assert.ok(lastRelease !== undefined && writerExit !== undefined && lastRelease.at <= writerExit.at, "the writer commits before it exits")
    assert.equal(end.code, 0, "the blocked peer does not make shutdown fail")
    // Owner trace order, not wall time: blocked write, then the accepted stop response, then any callback/close.
    const position = (found: (row: TraceRow) => boolean): number => mine.findIndex(found)
    const blockedAt = position((row) => row.event === "socket-write-blocked" && (row as TraceRow & { socket: number }).socket === blockedWrite.socket)
    const stopAt = position((row) => row.event === "stop-response" && (row as TraceRow & { callId: string }).callId === stopCall)
    const flushedAt = position(flushed)
    const closedAt = position((row) => row.event === "socket-closed" && (row as TraceRow & { socket: number }).socket === blockedWrite.socket)
    assert.ok(blockedAt >= 0 && stopAt > blockedAt, "the owner accepted stop after the read output blocked")
    assert.ok(flushedAt === -1 || flushedAt > stopAt, "the blocked write callback stayed pending until after stop was accepted")
    assert.ok(closedAt > stopAt && closedAt < mine.indexOf(end), "the drained owner closed the blocked socket before exiting")
    blocked.on("data", (chunk: Buffer) => { received.push(chunk) })
    blocked.resume()
    await Promise.race([closed, sleep(5000).then(() => { throw new Error("the blocked peer socket did not close") })])
  } finally {
    blocked.destroy()
    control.destroy()
    second.close()
  }
  const frames = Buffer.concat(received).toString("utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as { kind: string; requestId?: string; data?: string })
  const start = frames[0]
  assert.ok(start !== undefined)
  assert.deepEqual([start.kind, start.requestId], ["result-start", read.requestId], "the blocked peer received its committed stream start")
  assert.ok(!frames.some((frame) => frame.kind === "result-end"), "the blocked stream never completed")
  const delivered = frames.filter((frame) => frame.kind === "result-chunk").reduce((sum, frame) => sum + Buffer.from(frame.data ?? "", "base64").length, 0)
  assert.ok(delivered < body.length, "fewer body bytes reached the peer than the stream holds")

  for (const deadline = Date.now() + 5000; probeOwnership(store0.home) === "held" && Date.now() < deadline;) await sleep(25)
  assert.equal(probeOwnership(store0.home), "available", "ownership ends after the drained owner exits")
  const committed = observe(store0.home, read.requestId)
  assert.ok(observe(store0.home, queued.requestId).result !== null)
  assert.equal(committed.results, before.results + 2)
  assert.equal(committed.writeCount, before.writeCount + 2)
  const state = (recipient: string, id: string): unknown => (committed.receipts as { message_id: string; recipient_id: string; state: string }[])
    .find((row) => row.message_id === id && row.recipient_id === recipient)?.state
  assert.equal(state(BOB.teammateId, messageId), "read", "the committed read changed only its selected receipt")
  const saved = await recovery.select(read.requestId, read.incarnation)
  assert.ok(saved !== null)
  assert.equal(saved.text, readEnvelope.text, "the incomplete-output envelope is unchanged")
  assert.deepEqual((await recovery.list()).items.map((item) => item.requestId).sort(), [read.requestId, queued.requestId].sort())

  await store0.restart()
  for (const request of [read, queued]) {
    const envelope = await recovery.select(request.requestId, request.incarnation)
    assert.ok(envelope !== null)
    const out = sink()
    const conn = await DaemonConnection.open(store0.home)
    const output = new RecoveryOutput(out.stream as never)
    const parts: Buffer[] = []
    try {
      await retrySaved({ store: recovery, connection: conn, output, saved: envelope })
      const lines = out.text().trim().split("\n").map((line) => JSON.parse(line) as { outcome?: string; requestId?: string; result?: unknown; data?: string })
      const final = lines.at(-1)
      assert.deepEqual([final?.outcome, final?.requestId], ["replay", request.requestId], "the saved key replays its committed result")
      assert.equal(canonicalJson(final?.result), observe(store0.home, request.requestId).result)
      for (const line of lines) if (line.data !== undefined) parts.push(Buffer.from(line.data, "base64"))
    } finally {
      output.close()
      conn.close()
    }
    if (request === read) {
      const rebuilt = Buffer.concat(parts)
      assert.equal(rebuilt.length, body.length)
      assert.equal(createHash("sha256").update(rebuilt).digest("hex"), createHash("sha256").update(body).digest("hex"))
    }
  }
  assert.deepEqual(observe(store0.home, read.requestId), committed, "replay and observation add nothing")
  assert.equal((await recovery.list()).items.length, 0)
})

/** Bytes of one application frame with its 36-character callId and LF, from JSON.stringify, not the product canonicalizer. */
function wireBytes(request: unknown): number {
  return Buffer.byteLength(JSON.stringify({ ...request as object, callId: randomUUID() })) + 1
}

/**
 * Raw socket call. Returns every response frame's exact bytes (LF included) through the first correlated terminal
 * frame; an uncorrelated refusal waits for the daemon to close the socket.
 */
function rawCall(home: string, bytes: Buffer): Promise<{ frames: Buffer[]; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(home))
    const frames: Buffer[] = []
    let partial: Buffer[] = []
    let done = false
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("no terminal daemon frame within 20 s")) }, 20_000)
    const finish = (closed: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ frames, closed })
    }
    socket.on("data", (chunk: Buffer) => {
      for (let rest = chunk, newline = rest.indexOf(10); !done; newline = rest.indexOf(10)) {
        if (newline < 0) { partial.push(rest); return }
        const frame = Buffer.concat([...partial, rest.subarray(0, newline + 1)])
        partial = []
        rest = rest.subarray(newline + 1)
        frames.push(frame)
        let head: { kind: string; callId: string | null }
        try { head = JSON.parse(frame.toString("utf8")) as { kind: string; callId: string | null } } catch(error) {
          done = true
          clearTimeout(timer)
          socket.destroy()
          reject(new Error("malformed daemon frame", { cause: error }))
          return
        }
        if (head.kind !== "result-start" && head.kind !== "result-chunk" && !(head.kind === "error" && head.callId === null)) finish(false)
      }
    })
    socket.once("close", () => { finish(true) })
    socket.on("error", () => undefined)
    socket.write(bytes)
  })
}

function frameOf(request: unknown, callId: string = randomUUID()): Buffer {
  return Buffer.from(`${JSON.stringify({ ...request as object, callId })}\n`)
}

function parsed(frame: Buffer | undefined): Record<string, unknown> {
  assert.ok(frame !== undefined, "a daemon frame was received")
  return JSON.parse(frame.toString("utf8")) as Record<string, unknown>
}

test("request and body byte limits hold at -1/0/+1 from publication through the real daemon; refusals change nothing", LIMIT, async(t) => {
  const store0 = await daemon(t)
  const recovery = await RecoveryStore.open(store0.home)
  // A 1 MiB body of escaped control characters (6 wire bytes each) ending in a two-byte scalar.
  const body = (bytes: number): string => `${"\u0001".repeat(bytes - 2)}é`
  // Pads a multibyte subject until the full wire frame, callId and LF included, has `target` bytes.
  const sized = (target: number, text = body(BODY_LIMIT)): Extract<RequestV1, { op: "send" }> => {
    const base = send(store0, text)
    base.input.subject = "s"
    const extra = target - wireBytes(base)
    assert.ok(extra >= 0)
    base.input.subject = `s${"é".repeat(Math.floor(extra / 2))}${extra % 2 === 1 ? "s" : ""}`
    assert.equal(wireBytes(base), target)
    return base
  }
  const before = observe(store0.home, randomUUID())
  const committed: string[] = []
  // Wire limit -1 and 0 with a full body, then body limit -1 below the wire limit.
  const accepted: [string, number, number][] = [
    ["wire limit -1", REQUEST_LIMIT - 1, BODY_LIMIT],
    ["wire limit 0", REQUEST_LIMIT, BODY_LIMIT],
    ["body limit -1", REQUEST_LIMIT - 1024, BODY_LIMIT - 1],
  ]
  for (const [name, wire, bytes] of accepted) {
    const request = sized(wire, body(bytes))
    assert.equal(Buffer.byteLength(request.input.body), bytes)
    const saved = await recovery.publish(request)
    // The durable record omits the callId field and LF that the wire frame adds.
    assert.equal(Buffer.byteLength(saved.text), Buffer.byteLength(JSON.stringify(request)))
    assert.equal(wireBytes(request), Buffer.byteLength(saved.text) + 49)
    const final = await retriedLine<{ outcome: string; requestId: string }>(store0.home, recovery, saved)
    assert.deepEqual([final.outcome, final.requestId], ["committed", request.requestId], `${name} commits`)
    committed.push(request.requestId)
  }
  const stored = observe(store0.home, committed[2] ?? "")
  assert.equal(stored.results, before.results + 3)
  assert.equal(stored.writeCount, before.writeCount + 3)
  const digest = (bytes: number): string => createHash("sha256").update(body(bytes)).digest("hex")
  const digests = (stored.messages as { body_sha256: string }[]).map((row) => row.body_sha256)
  assert.equal(digests.filter((sha) => sha === digest(BODY_LIMIT)).length, 2, "both full bodies stored exactly")
  assert.equal(digests.filter((sha) => sha === digest(BODY_LIMIT - 1)).length, 1, "the body limit -1 body stored exactly")
  assert.equal((await recovery.list()).items.length, 0)

  // One byte over either limit: publication refuses before any record, and the client sends nothing.
  const overFrame = sized(REQUEST_LIMIT + 1)
  const overBody = sized(REQUEST_LIMIT - 1024, body(BODY_LIMIT + 1))
  assert.equal(Buffer.byteLength(overBody.input.body), BODY_LIMIT + 1)
  await assert.rejects(recovery.publish(overFrame), failsWith(2, /FRAME_TOO_LARGE/))
  await assert.rejects(recovery.publish(overBody), failsWith(2, /BODY_TOO_LARGE/))
  assert.deepEqual((await recovery.list()).items, [], "no envelope or staging file for refused publications")
  // The in-process client refuses before any socket write; the test spies on every Socket write in this process.
  const client = await DaemonConnection.open(store0.home)
  const writes = t.mock.method(Socket.prototype, "write")
  try {
    await assert.rejects(client.call({ type: "execute", request: overFrame }), failsWith(2, /request frame exceeds the daemon limit/))
    assert.equal(writes.mock.callCount(), 0, "the refused call wrote nothing to any socket")
  } finally {
    writes.mock.restore()
    client.close()
  }

  // Raw frames reach the real daemon. Each refusal is distinct and changes no store row or counter.
  const small = send(store0, "raw refusal")
  const callId = randomUUID()
  const cases: [string, Buffer, string, boolean][] = [
    ["frame one byte over", frameOf(overFrame), "FRAME_TOO_LARGE", false],
    ["body one byte over", frameOf(overBody, callId), "BODY_TOO_LARGE", true],
    ["unsupported version", frameOf({ ...small, v: 2 }, callId), "UNSUPPORTED_VERSION", true],
    ["unknown input field", frameOf({ ...small, input: { ...small.input, extra: true } }, callId), "UNKNOWN_FIELD", true],
    ["invalid UTF-8", Buffer.concat([Buffer.from(`{"v":1,"callId":"${callId}","inputVersion":1,"body":"`), Buffer.from([0xc3, 0x28]), Buffer.from("\"}\n")]), "INVALID_UTF8", false],
  ]
  assert.equal(cases[0]?.[1].length, REQUEST_LIMIT + 1)
  for (const [name, bytes, code, correlated] of cases) {
    const answer = await rawCall(store0.home, bytes)
    assert.equal(answer.frames.length, 1, name)
    const frame = parsed(answer.frames[0])
    assert.deepEqual([frame["kind"], frame["outcome"], frame["code"]], ["error", "rejected", code], name)
    assert.equal(frame["callId"], correlated ? callId : null, `${name} correlation`)
    if (correlated) assert.equal(frame["requestId"], name === "body one byte over" ? overBody.requestId : small.requestId, `${name} request`)
    else assert.equal(answer.closed, true, `${name} closes the connection`)
  }
  assert.deepEqual(observe(store0.home, committed[2] ?? ""), stored, "refusals change no row or counter")
})

test("read result frames at 8 MiB -1/0/+1 and metadata overflow through the real daemon", LIMIT, async(t) => {
  const ids: string[] = []
  const store0 = await daemon(t, (db) => {
    const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
    for (let index = 0; index < 4; index += 1) {
      const sent = mail.execute(send({ incarnation: db.incarnation, configRevision: "a".repeat(64) }, `placeholder ${String(index)}`), NOW)
      assert.ok(sent.result.op === "send")
      ids.push(sent.result.data.message.messageId)
    }
  })
  const identity = (actor: ActorRef, teammate: string): Record<string, unknown> => ({ ...actor, session: "Alpha", teammate })
  // Literal M01 read result, independent of the producer's views and sizing. Stamps have a fixed width.
  const expected = (id: string, seq: number, text: string): Record<string, unknown> => ({ resultVersion: 1, op: "read", kind: "snapshot", data: {
    actor: identity(BOB, "Bob"), empty: false, remaining: 0, cancelled: 0, selection: "oldest",
    items: [{ message: { messageId: id, threadId: id, creatorSessionId: SESSION, sender: identity(ALICE, "Alice"), recipients: [identity(BOB, "Bob")],
      timestamp: NOW, kind: "message", priority: "normal", replyExpected: false, inReplyTo: null, subject: null, replaceKey: null, expiresAt: null,
      body: { kind: "inline", text } },
    receipt: { messageId: id, recipientId: BOB.teammateId, seq, state: "read", enqueuedAt: NOW, notifiedAt: null, readAt: NOW, readBy: null,
      ackedAt: null, ackedBy: null, ackNote: null, cancelledAt: null, cancelledBy: null, supersededAt: null, supersededBy: null } }] } })
  const read = (id: string): Extract<RequestV1, { op: "read" }> => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(),
    incarnation: store0.incarnation, configRevision: store0.configRevision, caller: { mode: "explicit" }, op: "read",
    input: { actor: BOB, max: 10, latest: false, only: [id], audit: null } })
  const frameBytes = (request: RequestV1, result: unknown): number => Buffer.byteLength(`${JSON.stringify({ v: 1, callId: randomUUID(),
    requestId: request.requestId, incarnation: request.incarnation, outcome: "committed", kind: "result", result, nextRequestId: null })}\n`)

  // Test-owned setup through a held writer while the daemon is stopped: three sized bodies and one oversized subject.
  await run(process.execPath, [BIN, "daemon", "stop"], { env: store0.env, timeout: 15_000 })
  const requests = ids.map(read)
  const bodies: Buffer[] = []
  const db = openWriter(join(store0.home, "ttt.sqlite"))
  try {
    for (const [index, delta] of [-1, 0, 1].entries()) {
      const id = ids[index] ?? ""
      const request = requests[index]
      assert.ok(request !== undefined)
      const text = "z".repeat(RESULT_LIMIT + delta - frameBytes(request, expected(id, index + 1, "")))
      assert.equal(frameBytes(request, expected(id, index + 1, text)), RESULT_LIMIT + delta)
      bodies.push(seedLargeBody(db, id, Buffer.from(text)))
    }
    db.write((tx) => {
      tx.run(sql`update messages set subject=${"m".repeat(RESULT_LIMIT)} where id=${ids[3] ?? ""}`)
      return { value: undefined, changed: true }
    })
  } finally { db.close() }
  await store0.restart()

  for (const [index, delta] of [-1, 0].entries()) {
    const request = requests[index]
    assert.ok(request !== undefined)
    const answer = await rawCall(store0.home, frameOf(request))
    assert.equal(answer.frames.length, 1)
    assert.equal(answer.frames[0]?.length, RESULT_LIMIT + delta, `the inline result frame is exactly 8 MiB ${String(delta)}`)
    const frame = parsed(answer.frames[0])
    assert.deepEqual([frame["kind"], frame["outcome"], frame["requestId"]], ["result", "committed", request.requestId])
    assert.equal(canonicalJson(frame["result"]), observe(store0.home, request.requestId).result)
    const item = (frame["result"] as { data: { items: { message: { body: { kind: string; text: string } } }[] } }).data.items[0]
    assert.ok(item !== undefined)
    assert.equal(item.message.body.kind, "inline")
    assert.equal(item.message.body.text, bodies[index]?.toString("utf8"))
  }

  // One byte over: the same whole message uses a pinned body reference and a bounded stream.
  const over = requests[2]
  assert.ok(over !== undefined)
  const overCall = randomUUID()
  const streamed = await rawCall(store0.home, frameOf(over, overCall))
  const start = parsed(streamed.frames[0])
  const end = parsed(streamed.frames.at(-1))
  assert.deepEqual([start["kind"], start["outcome"], end["kind"]], ["result-start", "committed", "result-end"])
  // Every stream frame names this call, its request, the store incarnation and one stream.
  const streamId = start["streamId"]
  assert.equal(typeof streamId, "string")
  for (const frame of streamed.frames.map(parsed)) {
    assert.deepEqual([frame["callId"], frame["requestId"], frame["incarnation"], frame["streamId"]],
      [overCall, over.requestId, store0.incarnation, streamId], `${String(frame["kind"])} correlation`)
  }
  // Metadata digest: SHA-256 of the canonical retained result text, as stored with its effects.
  const retained = observe(store0.home, over.requestId).result
  assert.ok(retained !== null)
  assert.equal(canonicalJson(start["result"]), retained)
  const metadataSha256 = createHash("sha256").update(retained).digest("hex")
  assert.deepEqual([start["metadataSha256"], end["metadataSha256"]], [metadataSha256, metadataSha256])
  const overBody = bodies[2]
  assert.ok(overBody !== undefined)
  const bodySha256 = createHash("sha256").update(overBody).digest("hex")
  const reference = (start["result"] as { kind: string; data: { items: { message: { body: Record<string, unknown> } }[] } })
  assert.equal(reference.kind, "body-refs")
  assert.deepEqual(reference.data.items[0]?.message.body, { kind: "reference", messageId: ids[2], bytes: overBody.length, sha256: bodySha256 })
  assert.deepEqual(end["bodies"], [{ messageId: ids[2], bytes: overBody.length, sha256: bodySha256 }], "end summary names the literal body")
  const parts: Buffer[] = []
  for (const raw of streamed.frames.slice(1, -1)) {
    const chunk = parsed(raw) as { kind: string; messageId: string; offset: number; data: string }
    assert.equal(chunk.kind, "result-chunk")
    assert.equal(chunk.messageId, ids[2])
    assert.ok(raw.length <= CHUNK_FRAME_LIMIT, "each chunk frame fits 128 KiB with its LF")
    const bytes = Buffer.from(chunk.data, "base64")
    assert.ok(bytes.length > 0 && bytes.length <= CHUNK_LIMIT)
    assert.equal(chunk.offset, parts.reduce((sum, part) => sum + part.length, 0), "offsets are contiguous raw bytes")
    parts.push(bytes)
  }
  assert.deepEqual(Buffer.concat(parts), overBody)
  assert.deepEqual(observe(store0.home, over.requestId).pins, [{ position: 0, message_id: ids[2] }])

  // Metadata alone cannot fit: refused before any receipt, result, pin or counter change.
  const overflow = requests[3]
  assert.ok(overflow !== undefined)
  const settled = observe(store0.home, overflow.requestId)
  const refused = await rawCall(store0.home, frameOf(overflow))
  const error = parsed(refused.frames[0])
  assert.deepEqual([error["kind"], error["code"], error["requestId"]], ["error", "RESULT_TOO_LARGE", overflow.requestId])
  assert.deepEqual(observe(store0.home, overflow.requestId), settled, "metadata overflow changes nothing")
  assert.equal((settled.receipts as { message_id: string; state: string }[]).find((row) => row.message_id === ids[3])?.state, "unread")
})

test("128 open sockets are served, the 129th closes without dispatch, and a freed slot is reused", LIMIT, async(t) => {
  const store0 = await daemon(t)
  // An accepted slot stays live until the test closes it on purpose. Any other close or frame is recorded.
  type Slot = { socket: Socket; intended: boolean }
  const open: Slot[] = []
  const lost: string[] = []
  const closed = (socket: Socket): Promise<void> => socket.closed ? Promise.resolve()
    : new Promise((resolve) => { socket.once("close", () => { resolve() }) })
  const release = async(slot: Slot): Promise<void> => {
    slot.intended = true
    slot.socket.destroy()
    await closed(slot.socket)
  }
  const live = (): boolean => open.every((slot) => !slot.socket.closed && !slot.socket.destroyed)
  // One status exchange proves the daemon accepted the socket. Each attempt has its own deadline.
  const accepted = (deadline: number): Promise<Slot> => new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(store0.home))
    const slot: Slot = { socket, intended: false }
    const callId = randomUUID()
    let settled = false
    let text = ""
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      slot.intended = true
      socket.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const timer = setTimeout(() => { fail(new Error("no status before the attempt deadline")) }, Math.max(0, deadline - Date.now()))
    socket.setEncoding("utf8")
    socket.on("error", fail)
    socket.once("close", () => {
      if (settled && !slot.intended) lost.push(`accepted socket ${String(open.indexOf(slot))} closed`)
      fail(new Error("daemon closed the socket before status"))
    })
    socket.on("data", (chunk: string) => {
      if (settled) {
        if (!slot.intended) lost.push(`accepted socket ${String(open.indexOf(slot))} received ${chunk}`)
        return
      }
      text += chunk
      const line = text.indexOf("\n")
      if (line < 0) return
      try {
        const frame = JSON.parse(text.slice(0, line)) as { kind: string; callId: string }
        if (frame.kind !== "status" || frame.callId !== callId) throw new Error(`unexpected frame ${text.slice(0, line)}`)
      } catch(error) {
        fail(error)
        return
      }
      settled = true
      clearTimeout(timer)
      open.push(slot)
      resolve(slot)
    })
    socket.write(`${JSON.stringify({ v: 1, callId, op: "status" })}\n`)
  })
  // Full slots would block the daemon helper's own stop connection, so release them on every path.
  try {
    const filled = Date.now() + 30_000
    for (let index = 0; index < 128; index++) await accepted(filled)
    const before = observe(store0.home, randomUUID())
    const request = send(store0, "over the socket cap")
    const refused = await rawCall(store0.home, frameOf(request))
    assert.deepEqual(refused, { frames: [], closed: true }, "the 129th socket closes with no frame")
    assert.deepEqual(observe(store0.home, request.requestId), before, "the refused socket dispatched nothing")
    assert.equal(observe(store0.home, request.requestId).result, null)
    assert.deepEqual(lost, [], "all 128 accepted sockets stay live through the refusal")
    assert.ok(live())
    // Freeing one slot admits a new socket once the daemon observes the close.
    const freed = open.shift()
    assert.ok(freed !== undefined)
    await release(freed)
    let reused: Slot | undefined
    for (const until = Date.now() + 5_000; reused === undefined;) {
      try { reused = await accepted(until) } catch(error) {
        if (Date.now() >= until) throw error
        await sleep(50)
      }
    }
    assert.equal(open.length, 128)
    assert.deepEqual(lost, [], "the other 127 sockets stay live through the reuse")
    assert.ok(live())
  } finally {
    await Promise.all(open.splice(0).map(release))
  }
  await sleep(100)
  const status = await run(process.execPath, [BIN, "daemon", "status"], { env: store0.env, timeout: 5000 })
  assert.equal((JSON.parse(status.stdout) as { state: string }).state, "ready")
})

test("two claimants of one saved envelope commit once, with lost output or with two successful removers; saved bytes win over a changed source", LIMIT, async(t) => {
  const store0 = await daemon(t, undefined, "hold-writer-commit")
  const recovery = await RecoveryStore.open(store0.home)
  const source = join(store0.home, "source.txt")
  await writeFile(source, "original source bytes\n")
  const payload = await readMessagePayload(parseCommandArgs(["--file", source], MESSAGE_OPTIONS).values, undefined)
  assert.equal(payload.body, "original source bytes")
  const request = send(store0, payload.body)
  const saved = await recovery.publish(request)
  await writeFile(source, "changed after publication\n")
  const before = observe(store0.home, request.requestId)
  const claimants = [await DaemonConnection.open(store0.home), await DaemonConnection.open(store0.home)] as const
  const lostOutput = new RecoveryOutput(new Writable({ write(_chunk, _encoding, done) { done(new Error("stdout closed")) } }))
  const out = sink()
  const goodOutput = new RecoveryOutput(out.stream as never)
  try {
    // Claimant A is admitted first and held at its COMMIT.
    const first = retrySaved({ store: recovery, connection: claimants[0], output: lostOutput, saved })
    first.catch(() => undefined)
    await traced(store0.trace, (row) => row.event === "writer-commit-held")
    // Claimant B loads the same envelope and dispatches it. A query on B's socket after its execute frame
    // proves that the execute was admitted behind the held writer, not refused.
    const { tap, sent } = tapped(claimants[1])
    const second = retrySaved({ store: recovery, connection: tap, output: goodOutput, saved: await recovery.load(request.requestId, request.incarnation) })
    second.catch(() => undefined)
    // A failure before dispatch settles `second` instead, so the wait ends and the finally block runs.
    await Promise.race([sent.promise, second.then(() => { throw new Error("claimant B finished before dispatch") })])
    assert.equal((await claimants[1].call({ type: "query", query: inbox(store0, BOB) })).kind, "result")
    assert.deepEqual(observe(store0.home, request.requestId), before, "nothing is committed while A is held")
    await writeFile(`${store0.trace}.release`, "")
    await assert.rejects(first, failsWith(3, /result not delivered/))
    await second
  } finally {
    lostOutput.close()
    goodOutput.close()
    for (const connection of claimants) connection.close()
  }
  const final = JSON.parse(out.text().trim().split("\n").at(-1) ?? "") as { outcome: string; requestId: string; result: unknown }
  assert.deepEqual([final.outcome, final.requestId], ["replay", request.requestId], "the second claimant replays the first commit")
  const done = observe(store0.home, request.requestId)
  assert.equal(done.results, before.results + 1, "one retained result for both claimants")
  assert.equal(done.writeCount, before.writeCount + 1)
  assert.equal(done.messages.length, 1)
  assert.equal(canonicalJson(final.result), done.result, "the replay is the stored result text")
  const sha = createHash("sha256").update("original source bytes").digest("hex")
  assert.deepEqual((done.messages as { body_sha256: string }[]).map((row) => row.body_sha256), [sha], "the saved bytes were sent, not the changed source")
  assert.deepEqual((done.receipts as { recipient_id: string; state: string }[]).map((row) => [row.recipient_id, row.state]), [[BOB.teammateId, "unread"]])
  assert.equal((await recovery.list()).items.length, 0, "the delivering claimant removed the shared envelope")
  const shown = await recoveryCli(store0.home)("show", request.requestId)
  assert.equal(shown.code, 0, shown.stderr)
  const view = JSON.parse(shown.stdout) as { local: { kind: string }; server: { kind: string } }
  assert.deepEqual([view.local.kind, view.server.kind], ["absent", "retained"])
  assert.deepEqual(observe(store0.home, request.requestId), done, "show adds nothing")

  // Two successful claimants of one envelope: both deliver, both remove it, and the later removal is harmless.
  // The preload holds the next result COMMIT again, so both are admitted before either can finish.
  const twice = send(store0, "two successful removers")
  const shared = await recovery.publish(twice)
  const pair = [await DaemonConnection.open(store0.home), await DaemonConnection.open(store0.home)] as const
  const sinks = [sink(), sink()] as const
  const outputs = sinks.map((each) => new RecoveryOutput(each.stream as never))
  try {
    const firstOk = retrySaved({ store: recovery, connection: pair[0], output: outputs[0]!, saved: shared })
    firstOk.catch(() => undefined)
    for (const deadline = Date.now() + 10_000; ;) {
      const rows = await traced(store0.trace, (row) => row.event === "writer-commit-held")
      if (rows.filter((row) => row.event === "writer-commit-held").length === 2) break
      assert.ok(Date.now() < deadline, "the second result COMMIT was not held")
      await sleep(25)
    }
    const sent = Promise.withResolvers<undefined>()
    const tap = { call: (input: ApiCall, bodies?: BodySink): Promise<ApiOutcome> => {
      const answer = pair[1].call(input, bodies)
      if (input.type === "execute") sent.resolve(undefined)
      return answer
    } } as unknown as DaemonConnection
    const secondOk = retrySaved({ store: recovery, connection: tap, output: outputs[1]!, saved: await recovery.load(twice.requestId, twice.incarnation) })
    secondOk.catch(() => undefined)
    await Promise.race([sent.promise, secondOk.then(() => { throw new Error("claimant B finished before dispatch") })])
    assert.equal((await pair[1].call({ type: "query", query: inbox(store0, BOB) })).kind, "result")
    await writeFile(`${store0.trace}.release`, "")
    await Promise.all([firstOk, secondOk])
  } finally {
    for (const output of outputs) output.close()
    for (const connection of pair) connection.close()
  }
  const outcomes = sinks.map((each) => JSON.parse(each.text().trim().split("\n").at(-1) ?? "") as { outcome: string; requestId: string; result: unknown })
  assert.deepEqual(outcomes.map((each) => [each.outcome, each.requestId]), [["committed", twice.requestId], ["replay", twice.requestId]])
  const after = observe(store0.home, twice.requestId)
  assert.equal(after.results, done.results + 1, "one effect for both successful claimants")
  assert.equal(after.writeCount, done.writeCount + 1)
  assert.equal(after.messages.length, 2)
  assert.deepEqual(outcomes.map((each) => canonicalJson(each.result)), [after.result, after.result])
  assert.equal((await recovery.list()).items.length, 0, "both removals succeed; nothing remains")
})


type ShowView = { incarnation: string | null; local: { kind: string; reason?: string }; server: { kind: string; current?: string; reason?: string; code?: string } }

test("recover show reports old-incarnation, malformed-local, unsupported-result, stopped and incompatible owners without effects", LIMIT, async(t) => {
  const store0 = await daemon(t)
  const recovery = await RecoveryStore.open(store0.home)
  const shown = async(home: string, ...args: string[]): Promise<ShowView> => {
    const result = await recoveryCli(home)("show", ...args)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim().split("\n").length, 1, "show prints one disposition record")
    return JSON.parse(result.stdout) as ShowView
  }
  const kept = send(store0, "retained for show")
  const connection = await DaemonConnection.open(store0.home)
  try { assert.equal((await connection.call({ type: "execute", request: kept })).kind, "result") } finally { connection.close() }
  const before = observe(store0.home, kept.requestId)

  // A local envelope from an older store incarnation is reported against the current one, never looked up.
  const old = await recovery.publish(pending())
  let view = await shown(store0.home, old.request.requestId)
  assert.deepEqual([view.incarnation, view.local.kind, view.server.kind, view.server.current],
    [old.request.incarnation, "pending", "incarnation-mismatch", store0.incarnation])

  // A malformed local record is reported; without an incarnation it is not queried, with one it is.
  const broken = await recovery.publish(send(store0, "to be corrupted"))
  await writeFile(join(store0.home, "recovery", store0.incarnation, `${broken.request.requestId}.json`), `${broken.text} `)
  view = await shown(store0.home, broken.request.requestId)
  assert.deepEqual([view.local.kind, view.server.kind], ["invalid", "not-queried"])
  assert.match(view.local.reason ?? "", /invalid recovery record/)
  view = await shown(store0.home, broken.request.requestId, "--incarnation", store0.incarnation)
  assert.deepEqual([view.incarnation, view.local.kind, view.server.kind], [store0.incarnation, "invalid", "absent"], "the corrupt request was never dispatched")
  assert.deepEqual(observe(store0.home, kept.requestId), before)

  // A stopped owner is unavailable, and show does not start one.
  await run(process.execPath, [BIN, "daemon", "stop"], { env: store0.env, timeout: 15_000 })
  view = await shown(store0.home, kept.requestId)
  assert.deepEqual([view.local.kind, view.server.kind, view.server.reason], ["absent", "unavailable", "daemon stopped"])
  assert.equal(probeOwnership(store0.home), "available", "show never starts a daemon")

  // A retained result with an unsupported version is incompatible; show never executes anything instead.
  assert.ok(before.result !== null)
  const unsupported = before.result.replace("\"resultVersion\":1", "\"resultVersion\":2")
  assert.notEqual(unsupported, before.result)
  const db = openWriter(join(store0.home, "ttt.sqlite"))
  try {
    db.write((tx) => {
      tx.run(sql`update operation_results set result = ${unsupported} where request_id = ${kept.requestId}`)
      return { value: undefined, changed: false }
    })
  } finally { db.close() }
  await store0.restart()
  view = await shown(store0.home, kept.requestId)
  assert.deepEqual([view.local.kind, view.server.kind, view.server.reason], ["absent", "incompatible", "INCOMPATIBLE_RESULT"])
  assert.deepEqual(observe(store0.home, kept.requestId), { ...before, result: unsupported }, "show changes no row or write count")

  // Owners that answer status but cannot serve a lookup: only status is sent.
  const ready = { kind: "ready", incarnation: FAKE_INCARNATION, schemaVersion: 1, schemaDigest: "0".repeat(64) }
  for (const [api, state, application, expected] of [
    [{ min: 2, max: 2 }, "ready", ready, ["incompatible", "daemon messaging API range excludes version 1"]],
    [{ min: 1, max: 1 }, "unavailable", { kind: "unavailable", code: "RESTORE_REQUIRED" }, ["unavailable", "RESTORE_REQUIRED"]],
  ] as const) {
    const home = await realpath(await peerHome())
    const peer = await startFakePeer(home, (frame) => frame["op"] === "status" ? JSON.stringify({ v: 1, callId: frame["callId"], kind: "status", home,
      instanceId: randomUUID(), packageVersion: "0.2.0", configRevision: "ab".repeat(32), control: { min: 1, max: 1 }, api, state, application }) : null)
    t.after(peer.close)
    view = await shown(home, randomUUID(), "--incarnation", FAKE_INCARNATION)
    assert.deepEqual([view.local.kind, view.server.kind, view.server.reason], ["absent", ...expected])
    assert.deepEqual(peer.frames.map((frame) => frame["op"]), ["status"], "no lookup reaches an owner that cannot serve it")
  }
})

type BulkLine = { outcome: string; requestId: string; nextRequestId: string | null
  result: { op: string; data: { receipts: { messageId: string; state: string }[]; cursor: { rootRequestId: string; upper: number; after: number } | null } } }

/** Seeds 101 Alice-to-Bob messages through Board with distinct timestamps, recording their IDs in order. */
function bulkSeed(seeded: string[]): (db: BoardDatabase) => void {
  return (db) => {
    const local = { incarnation: db.incarnation, configRevision: "a".repeat(64) }
    const mail = new MailboxOperations(db, local)
    for (let i = 0; i < 101; i++) {
      const reply = mail.execute(send(local, `bulk ${i}`), new Date(Date.parse(NOW) + i * 1000).toISOString())
      seeded.push((JSON.parse(reply.resultText) as { data: { message: { messageId: string } } }).data.message.messageId)
    }
  }
}

function ackAll(store: Pick<Store, "incarnation" | "configRevision">, previousRequestId: string | null): Extract<RequestV1, { op: "ack-all" }> {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: store.incarnation, configRevision: store.configRevision,
    caller: { mode: "explicit" }, op: "ack-all", input: { actor: BOB, note: "bulk", audit: null, previousRequestId } }
}

/** ACK-all link rows, root first: `[{request_id, previous_request_id}]`. */
function links(home: string): unknown[] {
  const reader = openReader(join(home, "ttt.sqlite"))
  try {
    return reader.read((tx) => tx.all<{ request_id: string; previous_request_id: string | null }>(
      sql`select request_id, previous_request_id from operation_results where op = 'ack-all' order by previous_request_id is not null, request_id`).map((row) => ({ ...row })))
  } finally { reader.close() }
}

test("a real 101-receipt ACK-all chain survives lost output between batches, later mail and a rival successor", LIMIT, async(t) => {
  const seeded: string[] = []
  const store0 = await daemon(t, bulkSeed(seeded))
  const recovery = await RecoveryStore.open(store0.home)
  const root = ackAll(store0, null)
  const lines = (text: string): BulkLine[] => text.trim().split("\n").map((line) => JSON.parse(line) as BulkLine)

  // Batch 1 is delivered; the second write fails, so batch 2 commits but its output is lost.
  // Output may arrive in several slices; every write after the first complete line fails.
  const delivered: string[] = []
  const lossy = new RecoveryOutput(new Writable({ write(chunk: Buffer, _encoding, done) {
    if (delivered.join("").includes("\n")) { done(new Error("stdout closed")); return }
    delivered.push(chunk.toString("utf8"))
    done()
  } }))
  const connection = await DaemonConnection.open(store0.home)
  try {
    await assert.rejects(executeDurably({ store: recovery, connection, output: lossy, request: root }), failsWith(3, /committed result not delivered/))
  } finally { lossy.close(); connection.close() }
  const [first] = lines(delivered.join(""))
  assert.ok(first !== undefined)
  assert.deepEqual([first.outcome, first.requestId, first.nextRequestId], ["committed", root.requestId, null])
  assert.deepEqual(first.result.data.receipts.map(({ messageId }) => messageId), seeded.slice(0, 100), "batch 1 is the first 100 positions in insertion order")
  assert.deepEqual(first.result.data.cursor, { rootRequestId: root.requestId, upper: 101, after: 100 })
  const pendingIds = (await recovery.list()).items.map(({ requestId }) => requestId)
  assert.equal(pendingIds.length, 2, "root and its committed child keep their envelopes")
  const childId = pendingIds.find((id) => id !== root.requestId)
  assert.ok(childId !== undefined && childId !== null)
  assert.deepEqual(links(store0.home), [{ request_id: root.requestId, previous_request_id: null }, { request_id: childId, previous_request_id: root.requestId }])
  const child = observe(store0.home, childId)
  const childResult = JSON.parse(child.result ?? "null") as BulkLine["result"]
  assert.deepEqual(childResult.data.receipts.map(({ messageId }) => messageId), [seeded[100]], "batch 2 is the 101st position")
  assert.equal(childResult.data.cursor, null)
  assert.deepEqual((child.receipts as { state: string }[]).map(({ state }) => state), Array<string>(101).fill("acked"))

  // Mail above the frozen upper bound, and a rival local successor of the root.
  const later = await DaemonConnection.open(store0.home)
  const laterOutput = new RecoveryOutput(sink().stream as never)
  try {
    await executeDurably({ store: recovery, connection: later, output: laterOutput, request: send(store0, "above the frozen upper") })
  } finally { laterOutput.close(); later.close() }
  const rival = await recovery.publish({ ...root, requestId: randomUUID(), input: { ...root.input, previousRequestId: root.requestId } })
  const mid = observe(store0.home, root.requestId)
  assert.equal((mid.receipts as { state: string }[]).filter(({ state }) => state === "unread").length, 1, "the later message stays unread")

  // Recovery starts from the child, walks back to the root and replays both batches through the stored link.
  const out = sink()
  const output = new RecoveryOutput(out.stream as never)
  const again = await DaemonConnection.open(store0.home)
  try {
    await retrySaved({ store: recovery, connection: again, output, saved: await recovery.load(childId, store0.incarnation) })
  } finally { output.close(); again.close() }
  const replayed = lines(out.text())
  assert.deepEqual(replayed.map(({ outcome, requestId, nextRequestId }) => [outcome, requestId, nextRequestId]),
    [["replay", root.requestId, childId], ["replay", childId, null]])
  assert.equal(canonicalJson(replayed[0]?.result), mid.result, "root replay is its stored text")
  assert.equal(canonicalJson(replayed[1]?.result), child.result, "child replay is its stored text")
  assert.deepEqual(observe(store0.home, root.requestId), mid, "replay adds no result, write or receipt change")
  assert.deepEqual((await recovery.list()).items.map(({ requestId }) => requestId), [rival.request.requestId], "only the rival remains")

  // The rival cannot branch the committed chain: it is refused without effects and keeps its envelope.
  const rivalOut = sink()
  const rivalOutput = new RecoveryOutput(rivalOut.stream as never)
  const third = await DaemonConnection.open(store0.home)
  try {
    await assert.rejects(retrySaved({ store: recovery, connection: third, output: rivalOutput, saved: rival }), failsWith(1, /CONTINUATION_CONFLICT/))
  } finally { rivalOutput.close(); third.close() }
  assert.equal((JSON.parse(rivalOut.text().trim()) as { kind: string; code: string }).code, "CONTINUATION_CONFLICT")
  assert.deepEqual(observe(store0.home, root.requestId), mid)
  assert.deepEqual(links(store0.home), [{ request_id: root.requestId, previous_request_id: null }, { request_id: childId, previous_request_id: root.requestId }])
  assert.deepEqual((await recovery.list()).items.map(({ requestId }) => requestId), [rival.request.requestId])
})

/** Waits until the daemon trace holds at least `n` held writer COMMITs. */
async function heldCommits(trace: string, n: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while ((await readFile(trace, "utf8")).split("\n").filter((line) => line.includes("\"event\":\"writer-commit-held\"")).length < n) {
    assert.ok(Date.now() < deadline, `writer COMMIT ${n} was not held`)
    await sleep(25)
  }
}

test("two persisted successors race behind a held writer after later mail: one commits the frozen 101st receipt, one conflicts", LIMIT, async(t) => {
  const seeded: string[] = []
  const store0 = await daemon(t, bulkSeed(seeded), "hold-writer-commit")
  const release = (): Promise<void> => writeFile(`${store0.trace}.release`, "")
  const recovery = await RecoveryStore.open(store0.home)
  const root = ackAll(store0, null)
  const direct = await DaemonConnection.open(store0.home)
  const claimants = [await DaemonConnection.open(store0.home), await DaemonConnection.open(store0.home)] as const
  const sinks = [sink(), sink()] as const
  const outputs = [new RecoveryOutput(sinks[0].stream as never), new RecoveryOutput(sinks[1].stream as never)] as const
  try {
    // Root commits its first 100 positions and leaves a non-null cursor frozen at upper 101.
    const rootCall = direct.call({ type: "execute", request: root })
    await heldCommits(store0.trace, 1)
    await release()
    const rootDone = await rootCall
    assert.ok(rootDone.kind === "result")
    const cursor = rootDone.result as BulkLine["result"]
    assert.deepEqual(cursor.data.cursor, { rootRequestId: root.requestId, upper: 101, after: 100 })

    // Later mail commits before any successor runs; it lies above the frozen upper bound.
    const laterCall = direct.call({ type: "execute", request: send(store0, "arrived before the successor") })
    await heldCommits(store0.trace, 2)
    await release()
    assert.equal((await laterCall).kind, "result")

    // Two distinct persisted successor keys of the root.
    const a = await recovery.publish(ackAll(store0, root.requestId))
    const b = await recovery.publish(ackAll(store0, root.requestId))
    const before = observe(store0.home, a.request.requestId)
    const first = retrySaved({ store: recovery, connection: claimants[0], output: outputs[0], saved: a })
    first.catch(() => undefined)
    await heldCommits(store0.trace, 3)
    // B is admitted behind the held writer: a query on B's socket after its execute frame is answered.
    const { tap, sent } = tapped(claimants[1])
    const second = retrySaved({ store: recovery, connection: tap, output: outputs[1], saved: b })
    second.catch(() => undefined)
    await Promise.race([sent.promise, second.then(() => { throw new Error("successor B finished before dispatch") })])
    assert.equal((await claimants[1].call({ type: "query", query: inbox(store0, BOB) })).kind, "result")
    assert.deepEqual(observe(store0.home, a.request.requestId), before, "nothing is committed while A is held")
    await release()
    await first
    await assert.rejects(second, failsWith(1, /CONTINUATION_CONFLICT/))

    const committed = JSON.parse(sinks[0].text().trim()) as BulkLine
    assert.deepEqual([committed.outcome, committed.requestId, committed.nextRequestId], ["committed", a.request.requestId, null])
    assert.deepEqual(committed.result.data.receipts.map(({ messageId, state }) => [messageId, state]), [[seeded[100], "acked"]],
      "the successor selects exactly the frozen 101st receipt")
    assert.equal(committed.result.data.cursor, null)
    assert.equal((JSON.parse(sinks[1].text().trim()) as { code: string }).code, "CONTINUATION_CONFLICT")

    const done = observe(store0.home, a.request.requestId)
    assert.equal(done.results, before.results + 1, "one successor result")
    assert.equal(done.writeCount, before.writeCount + 1)
    const states = new Map((done.receipts as { message_id: string; state: string }[]).map((row) => [row.message_id, row.state]))
    assert.equal(states.size, 102)
    assert.ok(seeded.every((id) => states.get(id) === "acked"))
    assert.deepEqual([...states.values()].filter((state) => state === "unread"), ["unread"], "the later message stays unread")
    assert.deepEqual(links(store0.home), [{ request_id: root.requestId, previous_request_id: null }, { request_id: a.request.requestId, previous_request_id: root.requestId }])
    // Saved inputs stay exact: A's committed request is its envelope text; B's envelope is unchanged and retained.
    const reader = openReader(join(store0.home, "ttt.sqlite"))
    try {
      assert.equal(reader.read((tx) => tx.get<{ request: string }>(sql`select request from operation_results where request_id = ${a.request.requestId}`)?.request), a.text)
    } finally { reader.close() }
    assert.equal((await recovery.load(b.request.requestId, store0.incarnation)).text, b.text)
    assert.deepEqual((await recovery.list()).items.map(({ requestId }) => requestId), [b.request.requestId])
  } finally {
    for (const output of outputs) output.close()
    for (const connection of [direct, ...claimants]) connection.close()
  }
})

test("list cursors page past backslash entry names without losing later records", LIMIT, async(t) => {
  const { store, home } = await recoveryHome(t)
  const saved = await store.publish(pending())
  const root = join(home, "recovery")
  await writeFile(join(root, "a\\bad"), "unexpected top-level entry")
  await writeFile(join(root, saved.request.incarnation, "x\\y.json"), "unexpected child entry")
  const seen: { path: string; condition: string }[] = []
  let after: string | undefined
  for (;;) {
    const page = await store.list(after === undefined ? { max: 1 } : { max: 1, after })
    seen.push(...page.items.map(({ path, condition }) => ({ path, condition })))
    if (page.next === null) break
    after = page.next
  }
  const expected = ["a\\bad", `${saved.request.incarnation}/x\\y.json`,
    `${saved.request.incarnation}/${saved.request.requestId}.json`].sort()
  assert.deepEqual(seen.map(({ path }) => path).sort(), expected)
  assert.equal(seen.some(({ condition }) => condition === "pending"), true)
  assert.equal(seen.length, 3)
})

test("list pages respect the 1 MiB output bound before the record count", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const targets = Array.from({ length: 16 }, () => ({ sessionId: randomUUID(), teammateId: randomUUID() }))
  for (let index = 0; index < 1000; index += 1) {
    const incarnation = randomUUID()
    await store.publish(send({ incarnation, configRevision: "a".repeat(64) }, `record ${index}`, targets))
  }
  const seen = new Set<string>()
  let after: string | undefined
  let pages = 0
  for (;;) {
    const page = await store.list(after === undefined ? { max: 1000 } : { max: 1000, after })
    pages += 1
    assert.ok(Buffer.byteLength(`${JSON.stringify(page)}\n`) <= 1024 * 1024, "page stays within the output bound")
    for (const item of page.items) {
      assert.equal(seen.has(item.path), false, `record appears once: ${item.path}`)
      seen.add(item.path)
    }
    assert.ok(page.items.length > 0)
    if (page.next === null) break
    after = page.next
  }
  assert.equal(seen.size, 1000)
  assert.ok(pages > 1, "byte bound forces another page")
})

const PAGE_LIMIT = 1024 * 1024
/** The listing of a top-level entry that is not an incarnation directory. */
function topEntry(name: string): RecoveryItem {
  return { path: name, condition: "invalid", requestId: null, incarnation: null, op: null, actor: null,
    targets: [], targetsRemaining: null, reason: "unexpected recovery entry" }
}
/** Contract cursor: unpadded base64url of the canonical entry key. */
function cursorOf(incarnationEntry: string, fileEntry: string): string {
  return Buffer.from(canonicalJson({ v: 1, incarnationEntry, fileEntry })).toString("base64url")
}
function pageBytes(items: RecoveryItem[], next: string | null): number {
  return Buffer.byteLength(`${JSON.stringify({ v: 1, items, next })}\n`)
}

type FsCall = { name: "open" | "opendir" | "lstat" | "realpath"; path: string }
/** Routes the store's file-system calls through `hook`, which may observe, act first or throw. */
function fsHook(t: TestContext, hook: (call: FsCall) => void): () => void {
  const { open: openFile, opendir: openDir, lstat: statLink, realpath: real } = fsp
  const mocks = [
    t.mock.method(fsp, "open", async(path: PathLike, flags?: number | string, mode?: number) => {
      hook({ name: "open", path: String(path) }); return openFile(path, flags, mode)
    }),
    t.mock.method(fsp, "opendir", async(path: PathLike) => { hook({ name: "opendir", path: String(path) }); return openDir(path) }),
    t.mock.method(fsp, "lstat", async(path: PathLike) => { hook({ name: "lstat", path: String(path) }); return statLink(path) }),
    t.mock.method(fsp, "realpath", async(path: PathLike) => { hook({ name: "realpath", path: String(path) }); return real(path) }),
  ]
  syncBuiltinESMExports()
  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

test("local list pages land on the 1 MiB cap at -1, 0 and +1 bytes, reserving the cursor and LF", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const root = join(store.home, "recovery")
  const incarnation = randomUUID()
  const targets = Array.from({ length: 16 }, () => ({ sessionId: randomUUID(), teammateId: randomUUID() }))
  const record = (): RequestV1 => send({ incarnation, configRevision: "a".repeat(64) }, "page body", targets)
  await store.publish(record())
  await writeFile(join(root, "~tail"), "")
  const [first] = (await store.list({ max: 1 })).items
  assert.ok(first?.condition === "pending")
  const records = Math.floor((PAGE_LIMIT - 6000) / (Buffer.byteLength(JSON.stringify(first)) + 1))
  for (let index = 1; index < records; index += 1) await store.publish(record())
  const initial = await store.list({ max: 1000 })
  assert.equal(initial.items.length, records + 1)
  const pendingItems = initial.items.slice(0, records)
  assert.ok(pendingItems.every(({ condition }) => condition === "pending"))

  // Boundary entry B sorts after the "y…" fillers and before "~tail". B's item plus its own reserved cursor ends
  // the page at the cap -1/0/+1. Filler and B names have similar lengths, so each filler's own cursor fits.
  const boundary = "z".padEnd(100, "a")
  await writeFile(join(root, boundary), "")
  const fixed = Buffer.byteLength(JSON.stringify(topEntry(""))) + 1
  const fill = (remainder: number): string[] => {
    for (let k = 1; k < 64; k += 1) {
      const free = remainder - k * fixed
      if (free < k * 4 || free > k * 110) continue
      // Two-byte "é" padding, so the cap is reached by counting UTF-8 bytes, not code units.
      return [...Array(k).keys()].map((i) => {
        const pad = Math.floor(free / k) + (i < free % k ? 1 : 0) - 4
        return `y${String(i).padStart(3, "0")}${"é".repeat(Math.floor(pad / 2))}${pad % 2 === 1 ? "a" : ""}`
      })
    }
    return assert.fail(`no filler for ${remainder} bytes`)
  }
  const base = pageBytes([...pendingItems, topEntry(boundary)], cursorOf(boundary, ""))
  for (const delta of [-1, 0, 1]) {
    const names = fill(PAGE_LIMIT + delta - base)
    assert.ok(names.every((name) => Buffer.byteLength(name) > name.length), "every filler name is multibyte")
    for (const name of names) await writeFile(join(root, name), "")
    const expected = [...pendingItems, ...names.map(topEntry)]
    assert.equal(pageBytes([...expected, topEntry(boundary)], cursorOf(boundary, "")), PAGE_LIMIT + delta, "oracle hits its boundary")
    const page = await store.list({ max: 1000 })
    const bytes = Buffer.byteLength(`${JSON.stringify(page)}\n`)
    if (delta <= 0) {
      assert.deepEqual(page.items, [...expected, topEntry(boundary)])
      assert.equal(page.next, cursorOf(boundary, ""))
      assert.equal(bytes, PAGE_LIMIT + delta)
    } else {
      const last = names.at(-1)
      assert.ok(last !== undefined)
      assert.deepEqual(page.items, expected, "the item that would end one byte past the cap starts the next page")
      assert.equal(page.next, cursorOf(last, ""))
      assert.equal(bytes, pageBytes(expected, cursorOf(last, "")))
      assert.ok(bytes <= PAGE_LIMIT)
    }
    if (delta === 0) {
      const cli = await run(process.execPath, [BIN, "recover", "list", "--max", "1000"],
        { env: { ...process.env, TTT_HOME: store.home }, timeout: 30_000, maxBuffer: 2 * PAGE_LIMIT })
      assert.equal(cli.stdout, `${JSON.stringify(page)}\n`)
      assert.equal(Buffer.byteLength(cli.stdout), PAGE_LIMIT, "the CLI writes exactly the capped page")
    }
    const rest = await store.list({ max: 1000, after: page.next })
    assert.deepEqual(rest.items.map(({ path }) => path), delta <= 0 ? ["~tail"] : [boundary, "~tail"])
    assert.equal(rest.next, null)
    for (const name of names) await rm(join(root, name))
  }
})

test("local list previews 16 targets with the exact remainder, omits bodies and notes, and pages mixed entries", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const root = join(store.home, "recovery")
  const incarnation = randomUUID()
  const config = { incarnation, configRevision: "a".repeat(64) }
  const many = Array.from({ length: 17 }, () => ({ sessionId: randomUUID(), teammateId: randomUUID() }))
  const wide = await store.publish(send(config, "secret body seventeen", many))
  const exact = await store.publish(send(config, "secret body sixteen", many.slice(0, 16)))
  const read = await store.publish({ ...send(config, "unused"), op: "read", input: { actor: BOB, max: 10, latest: false, only: null, audit: null } })
  const ack = await store.publish({ ...send(config, "unused"), op: "ack",
    input: { actor: BOB, messageId: "ttt-20261024-120000-0123abcd", note: "secret ack note", audit: null } })
  const gone = await store.publish(send(config, "secret body removed"))
  const folder = join(root, incarnation)
  const entry = (name: string): string => `${incarnation}/${name}`
  const malformed = `${randomUUID()}.json`
  await writeFile(join(folder, malformed), "{}", { mode: 0o600 })
  const linked = `${randomUUID()}.json`
  await writeFile(join(store.home, "elsewhere.json"), wide.text, { mode: 0o600 })
  await symlink(join(store.home, "elsewhere.json"), join(folder, linked))
  const staging = `.${randomUUID()}.tmp.${randomUUID()}`
  await writeFile(join(folder, staging), "partial", { mode: 0o600 })
  const stagingLink = `.${randomUUID()}.tmp.${randomUUID()}`
  await symlink(join(store.home, "elsewhere.json"), join(folder, stagingLink))
  const openDir = randomUUID()
  await mkdir(join(root, openDir))
  await chmod(join(root, openDir), 0o755)
  await writeFile(join(root, openDir, "hidden"), "not listed")
  const dirLink = randomUUID()
  await mkdir(join(store.home, "elsewhere-dir"))
  await symlink(join(store.home, "elsewhere-dir"), join(root, dirLink))
  for (const name of ["é-entry", "😀-entry"]) await writeFile(join(root, name), "")

  // The record named in this listing is removed after enumeration and before its summary opens it.
  const gonePath = join(folder, `${gone.request.requestId}.json`)
  const restore = fsHook(t, ({ name, path }) => { if (name === "open" && path === gonePath) rmSync(path, { force: true }) })
  const page = await store.list({ max: 1000 })
  restore()
  assert.equal(page.next, null)
  const KEYS = ["path", "condition", "requestId", "incarnation", "op", "actor", "targets", "targetsRemaining", "reason"]
  for (const item of page.items) assert.deepEqual(Object.keys(item), KEYS)
  assert.equal(JSON.stringify(page).includes("secret"), false, "bodies and ACK notes are never listed")
  const byPath = new Map(page.items.map((item) => [item.path, item]))
  const listed = (saved: typeof wide, targets: ActorRef[], remaining: number): void => {
    assert.deepEqual(byPath.get(entry(`${saved.request.requestId}.json`)), { path: entry(`${saved.request.requestId}.json`), condition: "pending",
      requestId: saved.request.requestId, incarnation, op: saved.request.op, actor: saved.request.input.actor, targets, targetsRemaining: remaining, reason: null })
  }
  listed(wide, many.slice(0, 16), 1)
  listed(exact, many.slice(0, 16), 0)
  listed(read, [], 0)
  listed(ack, [], 0)
  const diagnostic = (path: string, condition: RecoveryItem["condition"], reason: RegExp): void => {
    const item = byPath.get(path)
    assert.ok(item !== undefined, `listed: ${path}`)
    assert.deepEqual({ ...item, reason: null }, { ...topEntry(path), condition, reason: null })
    assert.ok(item.reason !== null && reason.test(item.reason), `${path}: ${String(item.reason)}`)
  }
  diagnostic(entry(`${gone.request.requestId}.json`), "changed", /ENOENT/)
  diagnostic(entry(malformed), "invalid", /invalid recovery record/)
  diagnostic(entry(linked), "invalid", /ELOOP/)
  diagnostic(entry(staging), "staging", /^interrupted preparation; never dispatched by recovery$/)
  for (const path of [entry(stagingLink), openDir, dirLink, "é-entry", "😀-entry"]) diagnostic(path, "invalid", /^unexpected recovery entry$/)
  assert.equal(page.items.length, 13)
  assert.equal(page.items.some(({ path }) => path.includes("hidden")), false, "a non-private incarnation directory is not entered")

  // One-item pages visit the same order, past multibyte and invalid names, without the removed record.
  const paged: string[] = []
  let after: string | undefined
  for (;;) {
    const one = await store.list(after === undefined ? { max: 1 } : { max: 1, after })
    paged.push(...one.items.map(({ path }) => path))
    if (one.next === null) break
    after = one.next
  }
  assert.deepEqual(paged, page.items.map(({ path }) => path).filter((path) => path !== entry(`${gone.request.requestId}.json`)))
})

test("a missing root lists empty without creating it; permission and I/O failures are errors, not empty pages", LIMIT, async(t) => {
  const { store, home } = await recoveryHome(t)
  assert.deepEqual(await store.list(), { v: 1, items: [], next: null })
  assert.deepEqual(await readdir(home), [], "listing creates no recovery directory")
  const parent = await mkdtemp(join(tmpdir(), "ttt-recovery-absent-"))
  t.after(async() => { await rm(parent, { recursive: true, force: true }) })
  const absent = join(parent, "absent", "home")
  assert.deepEqual(await (await RecoveryStore.open(absent)).list(), { v: 1, items: [], next: null })
  const cli = await recoveryCli(absent)("list")
  assert.equal(cli.code, 0, cli.stderr)
  assert.equal(cli.stdout, "{\"v\":1,\"items\":[],\"next\":null}\n")
  assert.deepEqual(await readdir(parent), [], "neither the store nor the CLI creates a missing home")

  const saved = await store.publish(pending())
  const root = join(store.home, "recovery")
  const folder = join(root, saved.request.incarnation)
  const record = join(folder, `${saved.request.requestId}.json`)
  const cases: [FsCall["name"], string, string][] = [
    ["lstat", root, "EACCES"], ["opendir", root, "EACCES"], ["opendir", folder, "EACCES"],
    ["open", record, "EACCES"], ["open", record, "EIO"],
  ]
  for (const [name, path, code] of cases) {
    const restore = fsHook(t, (call) => {
      if (call.name === name && call.path === path) throw Object.assign(new Error(`injected ${code}`), { code })
    })
    await assert.rejects(store.list(), (error) => (error as { code?: unknown }).code === code, `${name} ${code} at ${path}`)
    restore()
  }
  assert.equal((await store.list()).items.length, 1, "the record is intact after the failed listings")
})

test("invalid list cursors refuse before any file-system read; a valid cursor reads only below the root", LIMIT, async(t) => {
  const { store } = await recoveryHome(t)
  const saved = await store.publish(pending())
  const root = join(store.home, "recovery")
  const raw = (text: string): string => Buffer.from(text).toString("base64url")
  const bad = [
    "", "not base64!", `${cursorOf("a", "")}=`, raw("{\"v\":1}"),
    raw("{\"v\":1,\"incarnationEntry\":\"a\",\"fileEntry\":\"\"}"),
    raw(canonicalJson({ fileEntry: "", incarnationEntry: "..", v: 1 })),
    raw(canonicalJson({ fileEntry: "", incarnationEntry: "a/b", v: 1 })),
    raw(canonicalJson({ fileEntry: "", incarnationEntry: "a\u0000b", v: 1 })),
    raw(canonicalJson({ fileEntry: "../x", incarnationEntry: "a", v: 1 })),
    raw(canonicalJson({ fileEntry: "", incarnationEntry: "", v: 1 })),
    raw(canonicalJson({ extra: 1, fileEntry: "", incarnationEntry: "a", v: 1 })),
    raw(canonicalJson({ fileEntry: "", incarnationEntry: "a", v: 2 })),
    Buffer.from([0xff, 0xfe]).toString("base64url"),
    raw("{\"fileEntry\":\"\",\"incarnationEntry\":\"\\ud800\",\"v\":1}"),
    "A".repeat(4097),
  ]
  const calls: FsCall[] = []
  fsHook(t, (call) => { calls.push(call) })
  for (const cursor of bad) {
    calls.length = 0
    await assert.rejects(store.list({ after: cursor }), failsWith(2, /invalid list cursor|noncanonical list cursor/), cursor)
    assert.deepEqual(calls, [], `no read for ${JSON.stringify(cursor)}`)
  }
  calls.length = 0
  assert.deepEqual(await store.list({ after: cursorOf("~", "") }), { v: 1, items: [], next: null })
  assert.ok(calls.length > 0)
  assert.ok(calls.every(({ path }) => path === root || path.startsWith(`${root}/`)), JSON.stringify(calls))
  assert.equal(calls.some(({ name }) => name === "open"), false, "no record before the cursor is opened")
  assert.equal((await store.list({ after: cursorOf(saved.request.incarnation, "") })).items[0]?.requestId, saved.request.requestId)
})

test("a stalled output callback fails the write and a late callback cannot crash or succeed", LIMIT, async() => {
  let late: (() => void) | undefined
  const stream = new Writable({ write(_chunk, _encoding, done) { late = done } })
  const output = new RecoveryOutput(stream)
  const started = Date.now()
  await assert.rejects(output.write("x"), /output stalled/)
  assert.ok(Date.now() - started >= 4_500)
  late?.()
  await sleep(50)
  await assert.rejects(output.write("y"), /output stalled/)
  output.close()
})

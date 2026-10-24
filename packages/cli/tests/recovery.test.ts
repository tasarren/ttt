/**
 * Application transport against the real source daemon and against a fake peer. The daemon runs under the
 * test-only preload so its process IDs are known and proven gone before its home is deleted.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, lstat, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { Readable, Writable } from "node:stream"
import { bodyRefsQuery, chunkFrames, peerHome, seedLargeBody, startFakePeer } from "./fixtures/recovery-peer.ts"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

import { sql } from "drizzle-orm"
import { MailboxOperations, REQUEST_LIMIT, canonicalJson, openWriter } from "@ttt/board"
import type { ActorRef, BoardDatabase, PageKeyV1, QueryV1, RequestV1 } from "@ttt/board"

import { CliError } from "../src/cli-error.ts"
import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload } from "../src/args.ts"
import { RecoveryStore, recordRef } from "../src/client/recovery.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { retrySaved } from "../src/client/invoke.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import type { ApiCall, ApiOutcome, BodySink } from "../src/client/connection.ts"
import { probeOwnership } from "../src/daemon/ownership.ts"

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
async function daemon(t: TestContext): Promise<Store> {
  await mkdir(TRACE_DIR, { recursive: true })
  const home = await mkdtemp(join(tmpdir(), "ttt-recovery-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  const { incarnation } = db
  seed(db)
  db.close()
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
  const { stdout } = await run(process.execPath, [BIN, "daemon", "start"], { env, timeout: 15_000 })
  const status = JSON.parse(stdout) as { state: string; configRevision: string; application: { incarnation?: string } }
  assert.equal(status.state, "ready")
  assert.equal(status.application.incarnation, incarnation)
  return { home, incarnation, configRevision: status.configRevision }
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

  const count = async(records: number, max?: number): Promise<number> => {
    const { store: s } = await recoveryHome(t)
    for (let index = 0; index < records; index += 1) await s.publish(pending())
    let total = 0
    let after: string | undefined
    for (;;) {
      const result = await s.list(after === undefined ? (max === undefined ? {} : { max }) : (max === undefined ? { after } : { after, max }))
      total += result.items.length
      assert.equal(new Set(result.items.map(({ path }) => path)).size, result.items.length)
      if (result.next === null) break
      after = result.next
    }
    return total
  }
  const small = await recoveryHome(t)
  for (let index = 0; index < 51; index += 1) await small.store.publish(pending())
  assert.equal((await small.store.list({ max: 49 })).items.length, 49)
  assert.equal((await small.store.list({ max: 50 })).items.length, 50)
  const defaultPage = await small.store.list()
  assert.equal(defaultPage.items.length, 50)
  assert.ok(defaultPage.next !== null)
  const next = defaultPage.next
  assert.equal((await small.store.list({ after: next })).items.length, 1)
  assert.equal(await count(999, 1000), 999)
  assert.equal(await count(1000, 1000), 1000)
  assert.equal(await count(1001, 1000), 1001)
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

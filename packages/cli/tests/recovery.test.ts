/**
 * Application transport against the real source daemon and against a fake peer. The daemon runs under the
 * test-only preload so its process IDs are known and proven gone before its home is deleted.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import type { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

import { sql } from "drizzle-orm"
import { MailboxOperations, canonicalJson, openWriter } from "@ttt/board"
import type { ActorRef, BoardDatabase, PageKeyV1, QueryV1, RequestV1 } from "@ttt/board"

import { CliError } from "../src/cli-error.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import type { ApiCall, BodySink } from "../src/client/connection.ts"
import { probeOwnership, socketPath } from "../src/daemon/ownership.ts"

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

/** A fake daemon socket. `answer` sees each decoded frame and returns a raw reply line, or null for silence. */
async function fakePeer(t: TestContext, answer: (frame: Record<string, unknown>) => string | null): Promise<{ home: string; frames: Record<string, unknown>[] }> {
  const home = await mkdtemp(join(tmpdir(), "ttt-peer-"))
  await mkdir(join(home, "run"))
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
        if (reply !== null) socket.write(`${reply}\n`)
      }
    })
  })
  await new Promise<void>((resolve) => { server.listen(socketPath(home), resolve) })
  t.after(async() => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    await rm(home, { recursive: true, force: true })
  })
  return { home, frames }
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
  const body = Buffer.alloc(8 * 1_048_576 + 1, 0x78)
  const sha256 = createHash("sha256").update(body).digest("hex")
  db.write((tx) => {
    tx.run(sql`update messages set body=${body.toString("utf8")},body_bytes=${body.length},body_sha256=${sha256},source_meta='{}' where id=${id}`)
    return { value: undefined, changed: true }
  })
  const peekQuery: QueryV1 = { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: store.incarnation, op: "peek",
    input: { actor: BOB, max: 10, latest: false, only: [id], from: null, headersOnly: false, after: null } }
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
  const chunksOf = (bytes: Buffer) => (header: Record<string, unknown>): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = []
    for (let offset = 0; offset < bytes.length; offset += 65_536) out.push({ ...header, offset, data: bytes.subarray(offset, offset + 65_536).toString("base64") })
    return out
  }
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

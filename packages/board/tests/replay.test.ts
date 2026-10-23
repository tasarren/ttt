import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"

import { MailboxOperations, OperationError, canonicalJson, openWriter } from "../src/index.ts"
import type { BoardDatabase, OperationReply, RequestV1 } from "../src/index.ts"

const LIMIT = { timeout: 120_000 }
const NOW = "2026-10-23T12:00:00.000Z"
const LATER = "2026-10-23T12:01:00.000Z"
const CONFIG = "a".repeat(64)
const CHANGED_CONFIG = "b".repeat(64)
const FRAME_LIMIT = 8 * 1024 * 1024
const SESSION_A = "00000000-0000-4000-8000-000000000001"
const SESSION_B = "00000000-0000-4000-8000-000000000002"
const ALICE = { sessionId: SESSION_A, teammateId: "00000000-0000-4000-8000-000000000003" }
const BOB = { sessionId: SESSION_B, teammateId: "00000000-0000-4000-8000-000000000004" }
const CAROL = { sessionId: SESSION_B, teammateId: "00000000-0000-4000-8000-000000000005" }
const OTHER = { sessionId: SESSION_A, teammateId: "00000000-0000-4000-8000-000000000006" }
type Actor = Extract<RequestV1, { op: "send" }>["input"]["actor"]

async function fixture(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-replay-"))
  const path = join(home, "ttt.sqlite")
  const handles = new Set<BoardDatabase>()
  t.after(async() => {
    try { for (const db of handles) db.close() }
    finally { await rm(home, { recursive: true, force: true }) }
  })
  const open = (configRevision = CONFIG) => {
    const db = openWriter(path)
    handles.add(db)
    return { db, mail: new MailboxOperations(db, { configRevision }) }
  }
  const first = open()
  first.db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION_A}, 'Alpha', 'alpha', ${NOW}), (${SESSION_B}, 'Beta', 'beta', ${NOW})`)
    for (const [actor, name] of [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"], [OTHER, "Other"]] as const) {
      tx.run(sql`insert into teammates values (${actor.teammateId}, ${actor.sessionId}, ${name}, ${name.toLowerCase()}, 'imported', ${NOW})`)
      tx.run(sql`insert into mailbox_sequences values (${actor.teammateId}, 1)`)
    }
    return { value: undefined, changed: true }
  })
  return { ...first, open }
}

function common(db: BoardDatabase) {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation,
    configRevision: CONFIG, caller: { mode: "explicit" } } as const
}

function sendRequest(db: BoardDatabase, body: string, targets: Actor[] = [BOB]): Extract<RequestV1, { op: "send" }> {
  return { ...common(db), op: "send", input: { actor: ALICE, targets, body, subject: null, priority: "normal",
    replyExpected: true, replaceKey: null, ttlSeconds: null, audit: null } }
}

function readRequest(db: BoardDatabase, actor = BOB, max = 10): Extract<RequestV1, { op: "read" }> {
  return { ...common(db), op: "read", input: { actor, max, latest: false, only: null, audit: null } }
}

function sent(reply: OperationReply) {
  assert.equal(reply.result.op, "send")
  return reply.result.data.message.messageId
}

function readData(reply: OperationReply) {
  assert.ok(reply.result.op === "read")
  return reply.result.data
}

function ackData(reply: OperationReply) {
  assert.ok(reply.result.op === "ack")
  return reply.result.data.receipt
}

function bulkData(reply: OperationReply) {
  assert.ok(reply.result.op === "ack-all")
  return reply.result.data
}

function stored(db: BoardDatabase, requestId: string) {
  const row = db.read((tx) => tx.get<{ request: string; result: string }>(sql`
    select request,result from operation_results where request_id=${requestId}`))
  assert.ok(row !== undefined)
  return row
}

function receipt(db: BoardDatabase, messageId: string, recipient = BOB.teammateId) {
  const row = db.read((tx) => tx.get(sql`select * from receipts where message_id=${messageId} and recipient_id=${recipient}`))
  assert.ok(row !== undefined)
  return row
}

function snapshot(db: BoardDatabase) {
  return db.read((tx) => Object.fromEntries(([
    ["store_meta", "id"], ["sessions", "id"], ["teammates", "id"], ["threads", "id"],
    ["messages", "store_seq"], ["message_recipients", "message_id,position"],
    ["receipts", "message_id,recipient_id"], ["mailbox_sequences", "teammate_id"],
    ["operation_results", "request_id"], ["operation_result_bodies", "request_id,position"],
    ["sqlite_sequence", "name"],
  ] as const).map(([table, order]) => [table, tx.all(sql.raw(`select * from ${table} order by ${order}`))])))
}

function rejectsWithoutChanges(db: BoardDatabase, code: string, action: () => unknown): void {
  const before = snapshot(db)
  assert.throws(action, (error: unknown) => error instanceof OperationError && error.code === code)
  assert.deepEqual(snapshot(db), before)
}

// Literal frame declaration is independent of the producer's canonicalizer and size calculation.
function frameBytes(result: unknown, request: { requestId: string; incarnation: string }, nextRequestId: string | null) {
  return Buffer.byteLength(JSON.stringify({ v: 1, callId: ALICE.teammateId, requestId: request.requestId,
    incarnation: request.incarnation, outcome: "committed", kind: "result", result, nextRequestId }) + "\n")
}

function imported(db: BoardDatabase, body: string, options: { subject?: string; seq?: number | null; acked?: boolean; targets?: Actor[] } = {}) {
  const id = `ttt-20261023-120000-${randomUUID().slice(0, 8)}`
  const targets = options.targets ?? [BOB]
  const digest = createHash("sha256").update(body).digest("hex")
  db.write((tx) => {
    tx.run(sql`insert into threads values (${id}, null, ${options.subject ?? null}, ${NOW})`)
    tx.run(sql`insert into messages (id,thread_id,sender_id,created_at,kind,priority,reply_expected,
      in_reply_to,subject,body,body_bytes,body_sha256,source_meta)
      values (${id},${id},${ALICE.teammateId},${NOW},'message','normal',1,'pruned-original-reference',
      ${options.subject ?? null},${body},${Buffer.byteLength(body)},${digest},'{}')`)
    for (const [position, actor] of targets.entries()) {
      tx.run(sql`insert into message_recipients values (${id},${position},${actor.teammateId})`)
      tx.run(sql`insert into receipts (message_id,recipient_id,state,mailbox_seq,enqueued_at,ack_note,source_record)
        values (${id},${actor.teammateId},${options.acked ? "acked" : "unread"},${options.seq ?? null},${NOW},
        ${options.acked ? "historical note" : null},'{}')`)
    }
    return { value: undefined, changed: true }
  })
  return { id, digest }
}

test("lost send result replays unchanged after reopen, label changes and later recipient actions", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "original\nbody", [CAROL, BOB])
  const original = f.mail.execute(request, NOW)
  const id = sent(original)
  assert.ok(original.result.op === "send")
  assert.deepEqual(original.result.data.message.recipients.map((actor) => actor.teammateId), [CAROL.teammateId, BOB.teammateId])
  assert.deepEqual(original.result.data.message.body, { kind: "inline", text: "original\nbody" })
  const bytes = stored(f.db, request.requestId)
  assert.equal(bytes.result, original.resultText)
  f.mail.execute(readRequest(f.db), LATER)
  f.db.write((tx) => {
    tx.run(sql`update teammates set name='Renamed',name_key='renamed' where id=${ALICE.teammateId}`)
    return { value: undefined, changed: true }
  })
  f.db.close()
  const reopened = f.open()
  const before = snapshot(reopened.db)
  const replay = reopened.mail.execute(request, LATER)
  assert.equal(replay.outcome, "replay")
  assert.equal(replay.resultText, bytes.result)
  assert.deepEqual(replay.result, original.result)
  assert.deepEqual(stored(reopened.db, request.requestId), bytes)
  assert.equal(receipt(reopened.db, id)["state"], "read")
  assert.equal(receipt(reopened.db, id, CAROL.teammateId)["state"], "unread")
  assert.deepEqual(snapshot(reopened.db), before)
})

test("historical ordered read and first ACK survive newer reads, fresh ACK and restart", LIMIT, async(t) => {
  const f = await fixture(t)
  const ids = ["first", "second", "third"].map((body) => sent(f.mail.execute(sendRequest(f.db, body, [BOB, CAROL]), NOW)))
  const request = readRequest(f.db, BOB, 2)
  request.input.audit = { session: "DetectedOrigin", window: "Operator" }
  const first = f.mail.execute(request, NOW)
  assert.deepEqual(readData(first).items.map((item) => item.message.messageId), ids.slice(0, 2))
  assert.equal(readData(first).remaining, 1)
  const newer = sent(f.mail.execute(sendRequest(f.db, "newer"), LATER))
  assert.deepEqual(readData(f.mail.execute(readRequest(f.db, BOB, 2), LATER)).items.map((item) => item.message.messageId), [ids[2], newer])
  const id = ids[0]
  assert.ok(id !== undefined)
  const ack = { ...common(f.db), op: "ack", input: { actor: BOB, messageId: id, note: "first note",
    audit: { session: "DetectedOrigin", window: "Reviewer" } } } satisfies RequestV1
  const acked = f.mail.execute(ack, LATER)
  const firstFacts = receipt(f.db, id)
  const freshAck = f.mail.execute({ ...ack, requestId: randomUUID(), input: { ...ack.input, note: "ignored later note", audit: null } }, LATER)
  assert.deepEqual(ackData(freshAck), ackData(acked))
  assert.deepEqual(receipt(f.db, id), firstFacts)
  assert.equal(firstFacts["read_by_window"], "Operator")
  assert.equal(firstFacts["acked_by_window"], "Reviewer")
  assert.equal(receipt(f.db, id, CAROL.teammateId)["state"], "unread")
  f.db.close()
  const reopened = f.open()
  const before = snapshot(reopened.db)
  assert.equal(reopened.mail.execute(request, LATER).resultText, first.resultText)
  assert.equal(reopened.mail.execute(ack, LATER).resultText, acked.resultText)
  assert.deepEqual(snapshot(reopened.db), before)
})

test("retained EMPTY differs from missing lookup and never consumes later mail", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = readRequest(f.db)
  const first = f.mail.execute(request, NOW)
  assert.deepEqual(readData(first).items, [])
  assert.equal(readData(first).empty, true)
  const id = sent(f.mail.execute(sendRequest(f.db, "arrived later"), LATER))
  const before = snapshot(f.db)
  assert.equal(f.mail.execute(request, LATER).resultText, first.resultText)
  assert.equal(f.mail.lookup(request.requestId, f.db.incarnation)?.resultText, first.resultText)
  assert.equal(f.mail.lookup(randomUUID(), f.db.incarnation), null)
  assert.equal(receipt(f.db, id)["state"], "unread")
  assert.deepEqual(snapshot(f.db), before)
})

test("current config changes permit retained replay but reject stale new admission and changed saved input", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "saved config")
  const original = f.mail.execute(request, NOW)
  f.db.close()
  const next = f.open(CHANGED_CONFIG)
  const before = snapshot(next.db)
  assert.equal(next.mail.execute(request, LATER).resultText, original.resultText)
  assert.equal(next.mail.lookup(request.requestId, next.db.incarnation)?.resultText, original.resultText)
  assert.deepEqual(snapshot(next.db), before)
  rejectsWithoutChanges(next.db, "CONFIG_REVISION_MISMATCH", () => next.mail.execute({ ...request, requestId: randomUUID() }, LATER))
  rejectsWithoutChanges(next.db, "REQUEST_KEY_CONFLICT", () => next.mail.execute({ ...request, configRevision: CHANGED_CONFIG }, LATER))
})

test("old incarnation refuses retained execution and lookup without changing current history", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "old incarnation")
  f.mail.execute(request, NOW)
  f.db.write((tx) => {
    tx.run(sql`update store_meta set incarnation=${randomUUID()} where id=1`)
    return { value: undefined, changed: true }
  })
  f.db.close()
  const reopened = f.open()
  rejectsWithoutChanges(reopened.db, "STORE_INCARNATION_MISMATCH", () => reopened.mail.execute(request, LATER))
  rejectsWithoutChanges(reopened.db, "STORE_INCARNATION_MISMATCH", () => reopened.mail.lookup(request.requestId, request.incarnation))
})

test("equivalent JSON order and escapes replay while actor, target order, body and options conflict", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "A\nB", [BOB, CAROL])
  const original = f.mail.execute(request, NOW)
  const reversed = Object.fromEntries(Object.entries({ ...request,
    input: Object.fromEntries(Object.entries(request.input).reverse()) }).reverse())
  const equivalent = JSON.stringify(reversed).replace("\"A\\nB\"", "\"\\u0041\\u000aB\"")
  const before = snapshot(f.db)
  assert.equal(f.mail.execute(equivalent, LATER).resultText, original.resultText)
  assert.deepEqual(snapshot(f.db), before)
  for (const input of [
    { ...request.input, actor: OTHER }, { ...request.input, targets: [CAROL, BOB] },
    { ...request.input, body: "different" }, { ...request.input, priority: "urgent" },
  ]) rejectsWithoutChanges(f.db, "REQUEST_KEY_CONFLICT", () => f.mail.execute({ ...request, input }, LATER))
})

test("eight queued same-key send and read attempts each serialize to one commit and seven replays", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "one durable effect")
  const before = f.db.read((tx) => tx.get<{ n: number }>(sql`select write_count as n from store_meta`))
  assert.ok(before !== undefined)
  const answers = await Promise.all(Array.from({ length: 8 }, async() => {
    await Promise.resolve()
    return f.mail.execute(request, NOW)
  }))
  assert.equal(answers.filter((answer) => answer.outcome === "committed").length, 1)
  assert.equal(answers.filter((answer) => answer.outcome === "replay").length, 7)
  assert.equal(new Set(answers.map((answer) => answer.resultText)).size, 1)
  f.db.read((tx) => {
    assert.equal(tx.get<{ n: number }>(sql`select count(*) as n from messages`)?.n, 1)
    assert.equal(tx.get<{ n: number }>(sql`select count(*) as n from operation_results`)?.n, 1)
    assert.equal(tx.get<{ n: number }>(sql`select write_count as n from store_meta`)?.n, before.n + 1)
  })
  const later = sent(f.mail.execute(sendRequest(f.db, "second stays unread"), LATER))
  const read = readRequest(f.db, BOB, 1)
  const readers = await Promise.all(Array.from({ length: 8 }, async() => {
    await Promise.resolve()
    return f.mail.execute(read, LATER)
  }))
  assert.equal(readers.filter((answer) => answer.outcome === "committed").length, 1)
  assert.equal(readers.filter((answer) => answer.outcome === "replay").length, 7)
  assert.equal(new Set(readers.map((answer) => answer.resultText)).size, 1)
  assert.ok(readers.every((answer) => readData(answer).items.length === 1))
  assert.equal(receipt(f.db, later)["state"], "unread")
  f.db.read((tx) => {
    assert.equal(tx.get<{ n: number }>(sql`select count(*) as n from operation_results`)?.n, 3)
    assert.equal(tx.get<{ n: number }>(sql`select write_count as n from store_meta`)?.n, before.n + 3)
  })
})

test("two queued fresh read keys consume disjoint batches and retain their own results", LIMIT, async(t) => {
  const f = await fixture(t)
  const ids = ["one", "two", "three", "four"].map((body) => sent(f.mail.execute(sendRequest(f.db, body), NOW)))
  const requests = [readRequest(f.db, BOB, 2), readRequest(f.db, BOB, 2)]
  const answers = await Promise.all(requests.map(async(request) => {
    await Promise.resolve()
    return f.mail.execute(request, NOW)
  }))
  const selected = answers.flatMap((answer) => readData(answer).items.map((item) => item.message.messageId))
  assert.deepEqual(selected, ids)
  assert.equal(new Set(selected).size, 4)
  const before = snapshot(f.db)
  for (const [index, request] of requests.entries()) assert.equal(f.mail.execute(request, LATER).resultText, answers[index]?.resultText)
  assert.deepEqual(snapshot(f.db), before)
})

for (const seq of [null, -2, 0]) test(`already-ACKed imported receipt preserves unknown first facts and sequence ${String(seq)}`, LIMIT, async(t) => {
  const f = await fixture(t)
  const { id } = imported(f.db, "historical", { acked: true, seq })
  const beforeReceipt = receipt(f.db, id)
  const request = { ...common(f.db), op: "ack", input: { actor: BOB, messageId: id, note: "must not replace", audit: null } } satisfies RequestV1
  const first = f.mail.execute(request, NOW)
  assert.deepEqual(ackData(first), { messageId: id, recipientId: BOB.teammateId, seq, state: "acked", enqueuedAt: NOW,
    notifiedAt: null, readAt: null, readBy: null, ackedAt: null, ackedBy: null, ackNote: "historical note",
    cancelledAt: null, cancelledBy: null, supersededAt: null, supersededBy: null })
  assert.deepEqual(receipt(f.db, id), beforeReceipt)
  const fresh = f.mail.execute({ ...request, requestId: randomUUID() }, LATER)
  assert.deepEqual(ackData(fresh), ackData(first))
  const beforeReplay = snapshot(f.db)
  assert.equal(f.mail.execute(request, LATER).resultText, first.resultText)
  assert.deepEqual(snapshot(f.db), beforeReplay)
})

for (const count of [99, 100, 101]) test(`ACK-all ${String(count)} receipts keeps the 100-position boundary and immutable successor chain`, LIMIT, async(t) => {
  const f = await fixture(t)
  const ids = Array.from({ length: count }, (_, index) => sent(f.mail.execute(sendRequest(f.db, `batch ${String(index)}`), NOW)))
  const request = { ...common(f.db), op: "ack-all", input: { actor: BOB, note: "batch", audit: null, previousRequestId: null } } satisfies RequestV1
  const first = f.mail.execute(request, NOW)
  const data = bulkData(first)
  assert.deepEqual(data.receipts.map((item) => item.messageId), ids.slice(0, 100))
  assert.equal(data.cursor === null, count <= 100)
  if (count > 100) {
    const last = ids[100]
    assert.ok(last !== undefined)
    assert.equal(receipt(f.db, last)["state"], "unread")
    const child = { ...request, requestId: randomUUID(), input: { ...request.input, previousRequestId: request.requestId } }
    const second = f.mail.execute(child, LATER)
    assert.deepEqual(bulkData(second).receipts.map((item) => item.messageId), [last])
    assert.equal(bulkData(second).cursor, null)
    assert.equal(f.mail.lookup(request.requestId, f.db.incarnation)?.nextRequestId, child.requestId)
    rejectsWithoutChanges(f.db, "CONTINUATION_CONFLICT", () => f.mail.execute({ ...child, requestId: randomUUID() }, LATER))
  }
  const before = snapshot(f.db)
  assert.equal(f.mail.execute(request, LATER).resultText, first.resultText)
  assert.equal(stored(f.db, request.requestId).result, first.resultText)
  assert.deepEqual(snapshot(f.db), before)
})

test("bulk root at exact encoded byte limit reserves a later successor UUID without changing retained bytes", LIMIT, async(t) => {
  const f = await fixture(t)
  const ids = ["one", "two", "three"].map((body) => sent(f.mail.execute(sendRequest(f.db, body), NOW)))
  const request = { ...common(f.db), op: "ack-all", input: { actor: BOB, note: "", audit: null, previousRequestId: null } } satisfies RequestV1
  const expected = { resultVersion: 1, op: "ack-all", kind: "snapshot", data: {
    actor: { ...BOB, session: "Beta", teammate: "Bob" },
    receipts: ids.slice(0, 2).map((messageId, index) => ({ messageId, recipientId: BOB.teammateId, seq: index + 1,
      state: "acked", enqueuedAt: NOW, notifiedAt: null, readAt: LATER, readBy: null, ackedAt: LATER,
      ackedBy: null, ackNote: "", cancelledAt: null, cancelledBy: null, supersededAt: null, supersededBy: null })),
    cursor: { rootRequestId: request.requestId, upper: 3, after: 2 },
  } }
  // Two identical notes change encoded size by two bytes. One label byte makes the exact limit attainable.
  if ((FRAME_LIMIT - frameBytes(expected, request, ALICE.teammateId)) % 2 !== 0) {
    expected.data.actor.teammate = "Bobb"
    f.db.write((tx) => {
      tx.run(sql`update teammates set name='Bobb',name_key='bobb' where id=${BOB.teammateId}`)
      return { value: undefined, changed: true }
    })
  }
  request.input.note = "x".repeat((FRAME_LIMIT - frameBytes(expected, request, ALICE.teammateId)) / 2)
  for (const item of expected.data.receipts) item.ackNote = request.input.note
  assert.equal(frameBytes(expected, request, ALICE.teammateId), FRAME_LIMIT)
  const first = f.mail.execute(request, LATER)
  assert.deepEqual(first.result, expected)
  const originalBytes = stored(f.db, request.requestId).result
  const later = sent(f.mail.execute(sendRequest(f.db, "after upper"), NOW))
  const child = { ...request, requestId: randomUUID(), input: { ...request.input, previousRequestId: request.requestId } }
  assert.deepEqual(bulkData(f.mail.execute(child, LATER)).receipts.map((item) => item.messageId), ids.slice(2))
  assert.equal(receipt(f.db, later)["state"], "unread")
  const before = snapshot(f.db)
  const replay = f.mail.execute(request, LATER)
  const observed = f.mail.lookup(request.requestId, f.db.incarnation)
  assert.ok(observed !== null)
  for (const answer of [replay, observed]) {
    assert.equal(answer.resultText, originalBytes)
    assert.equal(answer.nextRequestId, child.requestId)
    assert.equal(frameBytes(answer.result, request, answer.nextRequestId), FRAME_LIMIT)
  }
  assert.deepEqual(snapshot(f.db), before)
})

test("cancel splits a 101-position audience only at the persisted receipt cursor", LIMIT, async(t) => {
  const f = await fixture(t)
  const targets = [BOB, ...Array.from({ length: 100 }, () => ({ sessionId: SESSION_B, teammateId: randomUUID() }))]
  f.db.write((tx) => {
    for (const [index, actor] of targets.slice(1).entries()) {
      const name = `Recipient${String(index)}`
      tx.run(sql`insert into teammates values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'imported',${NOW})`)
    }
    return { value: undefined, changed: true }
  })
  const { id } = imported(f.db, "large audience", { targets })
  const request = { ...common(f.db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [id] },
    audit: null, previousRequestId: null } } satisfies RequestV1
  const first = f.mail.execute(request, NOW)
  assert.ok(first.result.op === "cancel")
  assert.deepEqual(first.result.data.items.map((item) => item.recipientId), targets.slice(0, 100).map((actor) => actor.teammateId))
  assert.deepEqual(first.result.data.cursor, { rootRequestId: request.requestId, upper: 1, after: { storeSeq: 1, position: 99 } })
  const tail = targets[100]
  assert.ok(tail !== undefined)
  assert.equal(receipt(f.db, id, tail.teammateId)["state"], "unread")
  const child = { ...request, requestId: randomUUID(), input: { ...request.input, previousRequestId: request.requestId } }
  const second = f.mail.execute(child, LATER)
  assert.ok(second.result.op === "cancel")
  assert.deepEqual(second.result.data.items, [{ messageId: id, recipientId: tail.teammateId, state: "cancelled", changed: true }])
  assert.equal(second.result.data.cursor, null)
  rejectsWithoutChanges(f.db, "CONTINUATION_CONFLICT", () => f.mail.execute({ ...child, requestId: randomUUID() }, LATER))
  const before = snapshot(f.db)
  assert.equal(f.mail.execute(request, LATER).resultText, first.resultText)
  assert.equal(f.mail.execute(child, LATER).resultText, second.resultText)
  assert.deepEqual(snapshot(f.db), before)
})

const escapedBody = () => "x".repeat(65_535) + "🌒" + "\u0001".repeat(Math.ceil(FRAME_LIMIT / 6))

for (const delta of [-1, 0, 1]) test(`sole imported result at frame limit ${String(delta)} selects snapshot or body reference exactly`, LIMIT, async(t) => {
  const f = await fixture(t)
  const { id } = imported(f.db, "x")
  const request = readRequest(f.db)
  const expected = { resultVersion: 1, op: "read", kind: "snapshot", data: {
    actor: { ...BOB, session: "Beta", teammate: "Bob" }, empty: false, remaining: 0, cancelled: 0, selection: "oldest",
    items: [{ message: { messageId: id, threadId: id, creatorSessionId: null,
      sender: { ...ALICE, session: "Alpha", teammate: "Alice" }, recipients: [{ ...BOB, session: "Beta", teammate: "Bob" }],
      timestamp: NOW, kind: "message", priority: "normal", replyExpected: true, inReplyTo: "pruned-original-reference",
      subject: null, replaceKey: null, expiresAt: null, body: { kind: "inline", text: "" } },
    receipt: { messageId: id, recipientId: BOB.teammateId, seq: null, state: "read", enqueuedAt: NOW,
      notifiedAt: null, readAt: NOW, readBy: null, ackedAt: null, ackedBy: null, ackNote: null,
      cancelledAt: null, cancelledBy: null, supersededAt: null, supersededBy: null } }],
  } }
  const item = expected.data.items[0]
  assert.ok(item !== undefined)
  item.message.body.text = "z".repeat(FRAME_LIMIT + delta - frameBytes(expected, request, null))
  const body = item.message.body.text
  const digest = createHash("sha256").update(body).digest("hex")
  // Test-owned import setup precedes the first operation or body pin.
  f.db.write((tx) => {
    tx.run(sql`update messages set body=${body},body_bytes=${Buffer.byteLength(body)},body_sha256=${digest} where id=${id}`)
    return { value: undefined, changed: true }
  })
  assert.equal(frameBytes(expected, request, null), FRAME_LIMIT + delta)
  const result = f.mail.execute(request, NOW)
  if (delta <= 0) {
    assert.deepEqual(result.result, expected)
    assert.equal(frameBytes(result.result, request, null), FRAME_LIMIT + delta)
  } else {
    assert.equal(result.result.kind, "body-refs")
    assert.deepEqual(readData(result).items[0]?.message.body,
      { kind: "reference", messageId: id, bytes: Buffer.byteLength(body), sha256: digest })
  }
  assert.equal(receipt(f.db, id)["state"], "read")
  const before = snapshot(f.db)
  assert.equal(f.mail.execute(request, LATER).resultText, result.resultText)
  assert.deepEqual(snapshot(f.db), before)
})

test("escaped imported body below raw cap retains exact references and byte chunks across restart", LIMIT, async(t) => {
  const f = await fixture(t)
  const body = escapedBody()
  assert.ok(Buffer.byteLength(body) < FRAME_LIMIT)
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > FRAME_LIMIT)
  const { id, digest } = imported(f.db, body, { seq: -3 })
  const request = readRequest(f.db)
  const original = f.mail.execute(request, NOW)
  assert.equal(original.result.kind, "body-refs")
  const data = readData(original)
  assert.equal(data.empty, false)
  assert.equal(data.items.length, 1)
  const item = data.items[0]
  assert.ok(item !== undefined)
  assert.equal(item.message.creatorSessionId, null)
  assert.equal(item.message.inReplyTo, "pruned-original-reference")
  assert.equal(item.receipt.seq, -3)
  assert.deepEqual(item.message.body, { kind: "reference", messageId: id, bytes: Buffer.byteLength(body), sha256: digest })
  const reference = item.message.body
  assert.deepEqual(f.db.read((tx) => tx.all(sql`select * from operation_result_bodies where request_id=${request.requestId}`)),
    [{ request_id: request.requestId, position: 0, message_id: id }])
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < reference.bytes;) {
    const chunk = f.mail.bodyChunk(reference, offset, 65_536)
    assert.ok(chunk.byteLength > 0 && chunk.byteLength <= 65_536)
    chunks.push(chunk)
    offset += chunk.byteLength
  }
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(body))
  const later = sent(f.mail.execute(sendRequest(f.db, "later unread"), LATER))
  f.db.close()
  const reopened = f.open()
  const before = snapshot(reopened.db)
  const replay = reopened.mail.execute(request, LATER)
  assert.equal(replay.resultText, original.resultText)
  assert.equal(reopened.mail.lookup(request.requestId, reopened.db.incarnation)?.resultText, original.resultText)
  assert.deepEqual(Buffer.from(reopened.mail.bodyChunk(reference, 65_536, 65_536)), Buffer.from(body).subarray(65_536, 131_072))
  assert.equal(receipt(reopened.db, later)["state"], "unread")
  assert.deepEqual(snapshot(reopened.db), before)
})

test("oversized non-body metadata refuses before receipt, result, pin or counter changes", LIMIT, async(t) => {
  const f = await fixture(t)
  const { id } = imported(f.db, "small body", { subject: "m".repeat(FRAME_LIMIT) })
  const request = readRequest(f.db)
  rejectsWithoutChanges(f.db, "RESULT_TOO_LARGE", () => f.mail.execute(request, NOW))
  assert.equal(receipt(f.db, id)["state"], "unread")
  assert.equal(f.mail.lookup(request.requestId, f.db.incarnation), null)
})

for (const corrupt of ["version", "shape", "missing-pin", "wrong-pin", "body-content"] as const) {
  test(`retained ${corrupt} refuses lookup and replay without executing again`, LIMIT, async(t) => {
    const f = await fixture(t)
    const needsPin = corrupt === "missing-pin" || corrupt === "wrong-pin" || corrupt === "body-content"
    const first = imported(f.db, needsPin ? escapedBody() : "small")
    const other = corrupt === "wrong-pin" ? imported(f.db, "different immutable body") : null
    const request = readRequest(f.db, BOB, 1)
    request.input.only = [first.id]
    f.mail.execute(request, NOW)
    f.db.write((tx) => {
      switch (corrupt) {
        case "version":
          tx.run(sql`update operation_results set result_version=2 where request_id=${request.requestId}`)
          break
        case "shape":
          tx.run(sql`update operation_results set result='{"resultVersion":1,"op":"read","kind":"snapshot","data":{}}' where request_id=${request.requestId}`)
          break
        case "missing-pin":
          tx.run(sql`delete from operation_result_bodies where request_id=${request.requestId}`)
          break
        case "wrong-pin": {
          assert.ok(other !== null)
          tx.run(sql`update operation_result_bodies set message_id=${other.id} where request_id=${request.requestId}`)
          break
        }
        case "body-content":
          // Same raw length and unchanged stored digest/pin: descriptor comparison alone cannot detect this.
          tx.run(sql`update messages set body=${"y" + escapedBody().slice(1)} where id=${first.id}`)
          break
      }
      return { value: undefined, changed: true }
    })
    rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.lookup(request.requestId, f.db.incarnation))
    rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.execute(request, LATER))
  })
}

for (const corrupt of ["read-order", "read-audit"] as const) {
  test(`captured ${corrupt} corruption refuses without rebuilding history from current rows`, LIMIT, async(t) => {
    const f = await fixture(t)
    for (const body of ["first", "second"]) f.mail.execute(sendRequest(f.db, body), NOW)
    const request = readRequest(f.db)
    request.input.audit = { session: "Origin", window: "OriginalReader" }
    const original = f.mail.execute(request, NOW)
    const damaged = structuredClone(original.result)
    assert.ok(damaged.op === "read")
    const first = damaged.data.items[0]
    assert.ok(first !== undefined)
    if (corrupt === "read-order") damaged.data.items.reverse()
    else first.receipt.readBy = { session: "Origin", window: "DifferentReader" }
    // Production encoder prepares valid canonical corruption; literal ordering/audit rules remain the oracle.
    const text = canonicalJson(damaged)
    f.db.write((tx) => {
      tx.run(sql`update operation_results set result=${text} where request_id=${request.requestId}`)
      return { value: undefined, changed: true }
    })
    rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.lookup(request.requestId, f.db.incarnation))
    rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.execute(request, LATER))
  })
}

test("captured send expiry cannot contradict original TTL and commit time", LIMIT, async(t) => {
  const f = await fixture(t)
  const request = sendRequest(f.db, "fixed expiry")
  request.input.ttlSeconds = 60
  const original = f.mail.execute(request, NOW)
  const damaged = structuredClone(original.result)
  assert.ok(damaged.op === "send")
  assert.equal(damaged.data.message.expiresAt, LATER)
  damaged.data.message.expiresAt = "2026-10-23T12:00:59.000Z"
  const text = canonicalJson(damaged)
  f.db.write((tx) => {
    tx.run(sql`update operation_results set result=${text} where request_id=${request.requestId}`)
    return { value: undefined, changed: true }
  })
  rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.lookup(request.requestId, f.db.incarnation))
  rejectsWithoutChanges(f.db, "INCOMPATIBLE_RESULT", () => f.mail.execute(request, LATER))
})

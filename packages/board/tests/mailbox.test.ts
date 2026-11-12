import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test, vi } from "vitest"
import type { TestContext } from "vitest"

import { MailboxOperations, OperationError, openWriter } from "../src/index.ts"
import type { ActorRef, BoardDatabase, OperationReply, RequestV1 } from "../src/index.ts"

const NOW = "2026-10-23T12:00:00.000Z"
const EXPIRED = "2026-10-23T12:00:01.000Z"
const CONFIG = "a".repeat(64)
const SESSION = "00000000-0000-4000-8000-000000000001"
const OTHER = "00000000-0000-4000-8000-000000000002"
const ALICE = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }
const BOB = { sessionId: OTHER, teammateId: "00000000-0000-4000-8000-000000000004" }
const CAROL = { sessionId: OTHER, teammateId: "00000000-0000-4000-8000-000000000005" }

async function fixture(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-mailbox-"))
  const handles: BoardDatabase[] = []
  t.onTestFinished(async() => { for (const db of handles) db.close(); await rm(home, { recursive: true, force: true }) })
  const open = (configRevision = CONFIG) => {
    const db = openWriter(join(home, "ttt.sqlite"))
    handles.push(db)
    return { db, mail: new MailboxOperations(db, { configRevision }) }
  }
  const f = open()
  f.db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION},'Alpha','alpha',${NOW}),(${OTHER},'Beta','beta',${NOW})`)
    for (const [actor, name] of [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"]] as const) tx.run(sql`insert into teammates (id, session_id, name, name_key, origin, created_at) values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'tmux',${NOW})`)
    return { value: undefined, changed: true }
  })
  return { ...f, open }
}
const common = (db: BoardDatabase) => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: CONFIG, caller: { mode: "explicit" } } as const)
function send(db: BoardDatabase, body: string, targets: ActorRef[] = [BOB], extra: { replaceKey?: string; ttlSeconds?: number; replyExpected?: boolean } = {}): Extract<RequestV1, { op: "send" }> {
  return { ...common(db), op: "send", input: { actor: ALICE, targets, body, subject: null, priority: "normal", replyExpected: extra.replyExpected ?? true, replaceKey: extra.replaceKey ?? null, ttlSeconds: extra.ttlSeconds ?? null, audit: null } }
}
const read = (db: BoardDatabase, only: string[] | null = null): Extract<RequestV1, { op: "read" }> =>
  ({ ...common(db), op: "read", input: { actor: BOB, max: 10, latest: false, only, audit: { session: "Beta", window: "Bob" } } })
const ack = (db: BoardDatabase, actor: ActorRef, messageId: string, note: string): RequestV1 => ({ ...common(db), op: "ack", input: { actor, messageId, note, audit: null } })
function sent(reply: OperationReply): string {
  assert.ok(reply.result.op === "send" || reply.result.op === "reply")
  return reply.result.data.message.messageId
}
const snapshot = (db: BoardDatabase) => db.read((tx) => ["threads", "messages", "receipts", "mailbox_sequences", "operation_results", "operation_result_bodies", "store_meta"]
  .map((table) => tx.all(sql.raw(`select * from ${table} order by rowid`))))
function refuses(db: BoardDatabase, code: string, action: () => unknown): void {
  const before = snapshot(db)
  assert.throws(action, (error: unknown) => error instanceof OperationError && error.code === code)
  assert.deepEqual(snapshot(db), before)
}
const receipts = (db: BoardDatabase, id: string) => db.read((tx) => tx.all<{ r: string; state: string; w: string | null; n: string | null }>(sql`select recipient_id as r,state,read_by_window as w,ack_note as n from receipts where message_id=${id} order by recipient_id`))

function threadUpdate(db: BoardDatabase, actor: ActorRef, threadId: string, action: "title" | "close" | "reopen", title: string | null = null): RequestV1 {
  return { ...common(db), op: "thread-update", input: { actor, threadId, action, title } }
}
function reply(db: BoardDatabase, actor: ActorRef, inReplyTo: string, reopen = false): RequestV1 {
  return { ...common(db), op: "reply", input: { actor, targets: [ALICE], body: "re", priority: "normal", replyExpected: true,
    replaceKey: null, ttlSeconds: null, audit: null, inReplyTo, audience: "sender", ...(reopen ? { reopen } : {}) } }
}
function threadRow(db: BoardDatabase, id: string) {
  return db.read((tx) => tx.get<{ state: string; subject: string | null; closed_at: string | null }>(sql`select state, subject, closed_at from threads where id = ${id}`))
}

test("ACC-43/44 thread lifecycle: participation, closed replies, reopen-and-reply, idempotent retries", async(t) => {
  const { db, mail } = await fixture(t)
  const root = sent(mail.execute(send(db, "root"), NOW))
  refuses(db, "NOT_PARTICIPANT", () => mail.execute(threadUpdate(db, CAROL, root, "close"), NOW))
  const closed = mail.execute(threadUpdate(db, ALICE, root, "close"), NOW)
  assert.ok(closed.result.op === "thread-update")
  assert.deepEqual([closed.result.data.thread.state, closed.result.data.changed], ["closed", true])
  const before = snapshot(db)
  refuses(db, "THREAD_CLOSED", () => mail.execute(reply(db, BOB, root), NOW))
  assert.deepEqual(snapshot(db), before, "an ordinary reply to a closed thread has no effects")
  const reopened = mail.execute(reply(db, BOB, root, true), NOW)
  assert.ok(reopened.result.op === "reply")
  assert.deepEqual([threadRow(db, root)?.state, threadRow(db, root)?.closed_at], ["open", null])
  const c = sent(mail.execute(reply(db, CAROL, root), NOW))
  mail.execute(threadUpdate(db, CAROL, root, "close"), NOW)
  assert.deepEqual([threadRow(db, root)?.state, c.length > 0], ["closed", true], "a committed reply makes its sender a participant")
  const titled = mail.execute(threadUpdate(db, ALICE, root, "title", "Renamed"), NOW)
  assert.ok(titled.result.op === "thread-update")
  assert.equal(threadRow(db, root)?.subject, "Renamed", "a participant may title a closed thread")

  const replayRoot = sent(mail.execute(send(db, "replay"), NOW))
  const request = reply(db, BOB, replayRoot)
  const first = mail.execute(request, NOW)
  const again = mail.execute(request, NOW)
  assert.deepEqual([again.outcome, again.resultText], ["replay", first.resultText], "a retried reply replays exactly")
  assert.equal(db.read((tx) => tx.get<{ n: number }>(sql`select count(*) as n from messages where thread_id = ${replayRoot}`)?.n), 2)
  const closeRequest = threadUpdate(db, ALICE, replayRoot, "close")
  const closeFirst = mail.execute(closeRequest, NOW)
  const closeAgain = mail.execute(closeRequest, NOW)
  assert.ok(closeFirst.result.op === "thread-update" && closeAgain.result.op === "thread-update")
  assert.deepEqual([closeFirst.result.data.changed, closeAgain.result.data.changed], [true, false], "close and reopen are idempotent")
  assert.equal(threadRow(db, replayRoot)?.state, "closed")
})

test("ACK-all 99/100/101 receipts chains into a successor only when work remains", async(t) => {
  for (const count of [99, 100, 101]) {
    const { db, mail } = await fixture(t)
    for (let index = 0; index < count; index++) mail.execute(send(db, `bulk ${index}`, [BOB], { replyExpected: index % 2 === 0 }))
    let previousRequestId: string | null = null
    let requests = 0
    let acked = 0
    for (;;) {
      const request: RequestV1 = { ...common(db), op: "ack-all", input: { actor: BOB, note: null, audit: null, previousRequestId } }
      const reply = mail.execute(request)
      requests++
      const data = (reply.result as { data: { receipts: { messageId: string }[]; skipped: string[]; cursor: unknown } }).data
      acked += data.receipts.length + data.skipped.length
      if (data.cursor === null) break
      previousRequestId = request.requestId
    }
    assert.equal(acked, count, `every receipt is ACKed or skipped (unanswered reply-expected) at ${count}`)
    assert.equal(requests, count <= 100 ? 1 : 2, `batch boundary at ${count}`)
    assert.equal(db.read((tx) => tx.get<{ n: number }>(sql`select count(*) as n from receipts where recipient_id = ${BOB.teammateId} and state = 'acked'`)?.n), Math.floor(count / 2))
  }
})

test("ack-all results retained before skipped existed replay byte-exact and continue; ack-check is exact and receipt-scoped", async(t) => {
  const { db, mail } = await fixture(t)
  for (let index = 0; index < 101; index++) mail.execute(send(db, `old ${index}`, [BOB], { replyExpected: false }), NOW)
  const request: RequestV1 = { ...common(db), op: "ack-all", input: { actor: BOB, note: null, audit: null, previousRequestId: null } }
  mail.execute(request, NOW)
  db.write((tx) => { tx.run(sql`update operation_results set result = json_remove(result, '$.data.skipped') where request_id = ${request.requestId}`); return { value: undefined, changed: true } })
  const stored = db.read((tx) => tx.get<{ result: string }>(sql`select result from operation_results where request_id = ${request.requestId}`))!.result
  assert.ok(!stored.includes("skipped"))
  assert.equal(mail.execute(request, NOW).resultText, stored, "replay keeps the pre-change bytes")
  assert.equal(mail.lookup(request.requestId, db.incarnation)?.resultText, stored)
  const next = mail.execute({ ...request, requestId: randomUUID(), input: { ...request.input, previousRequestId: request.requestId } }, NOW)
  assert.ok(next.result.op === "ack-all")
  assert.deepEqual([next.result.data.receipts.length, next.result.data.cursor], [1, null], "successor continues from the old cursor")

  const check = (actor: ActorRef, id: string) => {
    const result = mail.query({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: "ack-check", input: { actor, messageId: id } }, NOW)
    assert.ok(result.op === "ack-check")
    return result.data.owed
  }
  const ask = sent(mail.execute(send(db, "ask", [BOB, CAROL]), NOW))
  assert.deepEqual([check(BOB, ask), check(CAROL, ask), check(ALICE, ask)], [true, true, false], "the sender holds no receipt")
  mail.execute({ ...common(db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [ask] }, audit: null, previousRequestId: null } }, NOW)
  assert.deepEqual([check(BOB, ask), check(CAROL, ask)], [false, false], "terminal receipts are not ackable")
  const long = sent(mail.execute(send(db, "long thread", [BOB]), NOW))
  for (let index = 0; index < 1000; index++) mail.execute(reply(db, CAROL, long), NOW)
  assert.equal(check(BOB, long), true)
  mail.execute(reply(db, BOB, long), NOW)
  assert.equal(check(BOB, long), false, "a reply after 1000 thread messages still counts")
})

test("ACC-12/13/14 identity, send/reply/replace and receipt states change only selected receipts (DEC-121)", async(t) => {
  const { db, mail } = await fixture(t)
  refuses(db, "UNKNOWN_TARGET", () => mail.execute(send(db, "bad", [BOB, { ...CAROL, teammateId: randomUUID() }]), NOW))
  refuses(db, "UNKNOWN_ACTOR", () => mail.query({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: "inbox", input: { actor: { ...BOB, sessionId: SESSION } } }, NOW))
  refuses(db, "UNKNOWN_FIELD", () => mail.execute({ ...send(db, "x"), extra: true }, NOW))
  const old = sent(mail.execute(send(db, "old", [BOB, CAROL], { replaceKey: "k" }), NOW))
  const replacement = mail.execute(send(db, "new", [BOB], { replaceKey: "k" }), NOW)
  assert.ok(replacement.result.op === "send")
  assert.deepEqual(replacement.result.data.replaced, [{ messageId: old, recipientId: BOB.teammateId }])
  const reply = mail.execute({ ...common(db), op: "reply", input: { actor: CAROL, targets: [ALICE], body: "re", priority: "normal", replyExpected: false,
    replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: old, audience: "sender" } }, NOW)
  assert.ok(reply.result.op === "reply")
  assert.deepEqual([reply.result.data.message.threadId, reply.result.data.message.creatorSessionId], [old, SESSION])
  assert.deepEqual(receipts(db, old), [{ r: BOB.teammateId, state: "superseded", w: null, n: null }, { r: CAROL.teammateId, state: "unread", w: null, n: null }], "reply never implies read")
  const id = sent(mail.execute(send(db, "expires", [BOB, CAROL], { ttlSeconds: 1 }), NOW))
  const peekBefore = snapshot(db)
  const peek = mail.query({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: "peek", input: { actor: BOB, max: 1, latest: true, only: null, from: null, headersOnly: true, after: null } }, NOW)
  assert.ok(peek.op === "peek")
  assert.deepEqual([peek.data.items[0]?.message.messageId, peek.data.unread, peek.data.remaining], [id, 2, 1])
  assert.deepEqual(snapshot(db), peekBefore, "observation is neutral")
  mail.execute(read(db, [id]), NOW)
  assert.deepEqual(receipts(db, id).map((r) => [r.state, r.w]), [["read", "Bob"], ["unread", null]])
  const inbox = mail.query({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: "inbox", input: { actor: CAROL } }, EXPIRED)
  assert.ok(inbox.op === "inbox")
  assert.deepEqual([inbox.data.counts.unread, inbox.data.eligibleUnread], [2, 1], "expired mail stays unread until settled")
  refuses(db, "MESSAGE_EXPIRED", () => mail.execute(ack(db, CAROL, id, "late"), EXPIRED))
  const first = mail.execute(ack(db, BOB, id, "first"), EXPIRED)
  const again = mail.execute(ack(db, BOB, id, "ignored"), EXPIRED)
  assert.deepEqual(again.result, first.result, "first ACK facts persist")
  const cancel = mail.execute({ ...common(db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [id] }, audit: null, previousRequestId: null } }, EXPIRED)
  assert.ok(cancel.result.op === "cancel")
  assert.deepEqual(cancel.result.data.items.map((i) => [i.state, i.changed]), [["acked", false], ["cancelled", true]])
  sent(mail.execute(send(db, "settle", [BOB], { ttlSeconds: 1 }), NOW))
  assert.deepEqual([mail.settleExpired(EXPIRED), mail.settleExpired(EXPIRED)], [1, 0])
  const states = db.read((tx) => tx.all<{ state: string }>(sql`select distinct state from receipts order by state`)).map((r) => r.state)
  assert.deepEqual(states, ["acked", "cancelled", "superseded", "unread"])
})

test("ACC-15 exact replay after reopen and config change; conflicts, old incarnation, faults and corruption refuse", async(t) => {
  const f = await fixture(t)
  const request = send(f.db, "A\nB", [CAROL, BOB])
  const original = f.mail.execute(request, NOW)
  const id = sent(original)
  const empty = read(f.db, ["ttt-20000101-000000-00000000"])
  const emptyResult = f.mail.execute(empty, NOW)
  f.mail.execute(read(f.db), NOW)
  f.db.close()
  const next = f.open("b".repeat(64))
  const before = snapshot(next.db)
  const replay = next.mail.execute(JSON.stringify(Object.fromEntries(Object.entries(request).reverse())), EXPIRED)
  assert.deepEqual([replay.outcome, replay.resultText], ["replay", original.resultText])
  assert.equal(next.mail.lookup(empty.requestId, next.db.incarnation)?.resultText, emptyResult.resultText)
  assert.equal(next.mail.lookup(randomUUID(), next.db.incarnation), null)
  assert.deepEqual(snapshot(next.db), before)
  assert.deepEqual(receipts(next.db, id).map((r) => r.state), ["read", "unread"])
  refuses(next.db, "CONFIG_REVISION_MISMATCH", () => next.mail.execute({ ...request, requestId: randomUUID() }, EXPIRED))
  refuses(next.db, "REQUEST_KEY_CONFLICT", () => next.mail.execute({ ...request, input: { ...request.input, body: "different" } }, EXPIRED))
  const replace = { ...send(next.db, "replace", [BOB, CAROL], { replaceKey: "k" }), configRevision: "b".repeat(64) }
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const prepare = DatabaseSync.prototype.prepare
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, statement: string) {
    if (statement.trim().toLowerCase() === "commit") throw new Error("injected before commit")
    return prepare.call(this, statement)
  })
  assert.throws(() => next.mail.execute(replace, NOW))
  spy.mockRestore()
  assert.deepEqual(snapshot(next.db), before, "a failed commit rolls back every effect")
  assert.equal(next.mail.execute(replace, NOW).outcome, "committed")
  next.db.write((tx) => {
    tx.run(sql`update operation_results set result_version=2 where request_id=${replace.requestId}`)
    return { value: undefined, changed: true }
  })
  refuses(next.db, "INCOMPATIBLE_RESULT", () => next.mail.execute(replace, EXPIRED))
  next.db.write((tx) => {
    tx.run(sql`update store_meta set incarnation=${randomUUID()} where id=1`)
    return { value: undefined, changed: true }
  })
  next.db.close()
  const moved = f.open("b".repeat(64))
  refuses(moved.db, "STORE_INCARNATION_MISMATCH", () => moved.mail.execute(request, EXPIRED))
  refuses(moved.db, "STORE_INCARNATION_MISMATCH", () => moved.mail.lookup(request.requestId, request.incarnation))
})

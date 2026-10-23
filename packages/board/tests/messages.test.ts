import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"

import { MailboxOperations, OperationError, openWriter } from "../src/index.ts"
import type { ActorRef, BoardDatabase, OperationReply, QueryV1, RequestV1 } from "../src/index.ts"

const LIMIT = { timeout: 120_000 }
const NOW = "2026-10-23T12:00:00.000Z"
const EXPIRED = "2026-10-23T12:00:01.000Z"
const CONFIG = "a".repeat(64)
const SESSION = "00000000-0000-4000-8000-000000000001"
const OTHER_SESSION = "00000000-0000-4000-8000-000000000002"
const ALICE = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }
const BOB = { sessionId: OTHER_SESSION, teammateId: "00000000-0000-4000-8000-000000000004" }
const CAROL = { sessionId: OTHER_SESSION, teammateId: "00000000-0000-4000-8000-000000000005" }

async function fixture(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-messages-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.after(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION},'Alpha','alpha',${NOW}),(${OTHER_SESSION},'Beta','beta',${NOW})`)
    for (const [actor, name] of [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"]] as const) {
      tx.run(sql`insert into teammates values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'tmux',${NOW})`)
    }
    return { value: undefined, changed: true }
  })
  return { db, mail: new MailboxOperations(db, { configRevision: CONFIG }) }
}

function common(db: BoardDatabase) {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation,
    configRevision: CONFIG, caller: { mode: "explicit" } } as const
}
function send(db: BoardDatabase, body: string, targets: ActorRef[] = [BOB]): Extract<RequestV1, { op: "send" }> {
  return { ...common(db), op: "send", input: { actor: ALICE, targets, body, subject: null,
    priority: "normal", replyExpected: true, replaceKey: null, ttlSeconds: null, audit: null } }
}
function read(db: BoardDatabase, actor = BOB): Extract<RequestV1, { op: "read" }> {
  return { ...common(db), op: "read", input: { actor, max: 10, latest: false, only: null, audit: null } }
}
function query(db: BoardDatabase) { return { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation } as const }
function sent(reply: OperationReply): string {
  assert.ok(reply.result.op === "send" || reply.result.op === "reply" || reply.result.op === "broadcast")
  return reply.result.data.message.messageId
}
function snapshot(db: BoardDatabase): unknown {
  return db.read((tx) => Object.fromEntries(["sessions", "teammates", "threads", "messages", "message_recipients", "receipts", "mailbox_sequences", "operation_results", "operation_result_bodies", "store_meta", "sqlite_sequence"]
    .map((table) => [table, tx.all(sql.raw(`select * from ${table} order by rowid`))])))
}
function refuses(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => error instanceof OperationError && error.code === code)
}

test("send validates all targets before atomic effects and preserves independent recipients", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const before = snapshot(db)
  const unknown = { ...CAROL, teammateId: randomUUID() }
  refuses(() => mail.execute(send(db, "bad", [BOB, unknown]), NOW), "UNKNOWN_TARGET")
  assert.deepEqual(snapshot(db), before)
  const request = send(db, "hello", [BOB, CAROL])
  const id = sent(mail.execute(request, NOW))
  const consumed = mail.execute({ ...read(db), input: { ...read(db).input, only: [id], audit: { session: "Beta", window: "Bob" } } }, NOW)
  assert.ok(consumed.result.op === "read")
  assert.equal(consumed.result.data.items[0]?.receipt.state, "read")
  const rows = db.read((tx) => tx.all(sql`select recipient_id,state,read_by_window from receipts order by recipient_id`))
  assert.deepEqual(rows, [{ recipient_id: BOB.teammateId, state: "read", read_by_window: "Bob" }, { recipient_id: CAROL.teammateId, state: "unread", read_by_window: null }])
  const replayBefore = snapshot(db)
  assert.equal(mail.execute(request, EXPIRED).outcome, "replay")
  assert.deepEqual(snapshot(db), replayBefore)
})

test("replacement affects only overlap and reply preserves original thread without ACK", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const first = send(db, "old", [BOB, CAROL])
  first.input.replaceKey = " key with spaces "
  const old = sent(mail.execute(first, NOW))
  const replacement = send(db, "new")
  replacement.input.replaceKey = first.input.replaceKey
  const result = mail.execute(replacement, NOW)
  assert.ok(result.result.op === "send")
  assert.deepEqual(result.result.data.replaced, [{ messageId: old, recipientId: BOB.teammateId }])
  assert.deepEqual(db.read((tx) => tx.all(sql`select recipient_id,state from receipts where message_id=${old} order by recipient_id`)), [
    { recipient_id: BOB.teammateId, state: "superseded" }, { recipient_id: CAROL.teammateId, state: "unread" },
  ])
  const reply: RequestV1 = { ...common(db), op: "reply", input: { actor: CAROL, targets: [ALICE], body: "reply",
    priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: old, audience: "sender" } }
  const answer = mail.execute(reply, NOW)
  assert.ok(answer.result.op === "reply")
  assert.equal(answer.result.data.message.threadId, old)
  assert.equal(answer.result.data.message.creatorSessionId, SESSION)
  assert.equal(db.read((tx) => tx.get<{ state: string }>(sql`select state from receipts where message_id=${old} and recipient_id=${CAROL.teammateId}`))?.state, "unread")
  const bad = { ...reply, requestId: randomUUID(), input: { ...reply.input, targets: [BOB] } }
  const before = snapshot(db)
  refuses(() => mail.execute(bad, NOW), "STALE_TARGET")
  assert.deepEqual(snapshot(db), before)
})

test("expiry eligibility stays neutral, read-before-expiry ACKs later, cancellation differs from settlement", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const request = send(db, "expires", [BOB, CAROL])
  request.input.ttlSeconds = 1
  const id = sent(mail.execute(request, NOW))
  mail.execute(read(db), NOW)
  const before = snapshot(db)
  const inbox = mail.query({ ...query(db), op: "inbox", input: { actor: CAROL } }, EXPIRED)
  assert.ok(inbox.op === "inbox")
  assert.equal(inbox.data.counts.unread, 1)
  assert.equal(inbox.data.eligibleUnread, 0)
  assert.deepEqual(snapshot(db), before)
  refuses(() => mail.execute({ ...common(db), op: "ack", input: { actor: CAROL, messageId: id, note: null, audit: null } }, EXPIRED), "MESSAGE_EXPIRED")
  const ack = mail.execute({ ...common(db), op: "ack", input: { actor: BOB, messageId: id, note: "done", audit: { session: "Beta", window: "Bob" } } }, EXPIRED)
  assert.ok(ack.result.op === "ack")
  assert.equal(ack.result.data.receipt.readAt, NOW)
  const cancel = mail.execute({ ...common(db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [id] }, audit: null, previousRequestId: null } }, EXPIRED)
  assert.ok(cancel.result.op === "cancel")
  assert.deepEqual(cancel.result.data.items.map((item) => [item.state, item.changed]), [["acked", false], ["cancelled", true]])
  const second = send(db, "settle")
  second.input.ttlSeconds = 1
  const secondId = sent(mail.execute(second, NOW))
  assert.equal(mail.settleExpired(EXPIRED), 1)
  assert.equal(mail.settleExpired(EXPIRED), 0)
  assert.equal(db.read((tx) => tx.get<{ state: string }>(sql`select state from receipts where message_id=${secondId}`))?.state, "superseded")
})

test("peek filters before limits, latest pages render chronologically and every observation stays neutral", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const ids = ["one", "two", "three"].map((body) => sent(mail.execute(send(db, body), NOW)))
  const before = snapshot(db)
  const firstQuery: QueryV1 = { ...query(db), op: "peek", input: { actor: BOB, max: 1, latest: true, only: null, from: ALICE, headersOnly: true, after: null } }
  const first = mail.query(firstQuery, NOW)
  assert.ok(first.op === "peek")
  assert.deepEqual(first.data.items.map((item) => item.message.messageId), [ids[2]])
  assert.equal(first.data.unread, 3)
  assert.equal(first.data.matching, 3)
  assert.equal(first.data.remaining, 2)
  assert.ok(first.data.next)
  const next = mail.query({ ...firstQuery, input: { ...firstQuery.input, max: 2, after: first.data.next } }, NOW)
  assert.ok(next.op === "peek")
  assert.deepEqual(next.data.items.map((item) => item.message.messageId), ids.slice(0, 2))
  assert.equal(next.data.next, null)
  const only = mail.query({ ...firstQuery, input: { ...firstQuery.input, only: [ids[0]!], latest: false, headersOnly: false } }, NOW)
  assert.ok(only.op === "peek")
  assert.equal(only.data.matching, 1)
  assert.equal(only.data.remaining, 0)
  assert.equal(only.data.unread, 3)
  assert.deepEqual(snapshot(db), before)
})

test("status pages preserve missing intended receipts and thread can start from absent imported root", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const id = sent(mail.execute(send(db, "\n  preview line\nbody", [BOB, CAROL]), NOW))
  const pruned = "ttt-20261001-000000-deadbeef"
  db.write((tx) => {
    tx.run(sql`delete from receipts where message_id=${id} and recipient_id=${CAROL.teammateId}`)
    tx.run(sql`insert into threads values (${pruned},null,null,${NOW})`)
    tx.run(sql`update messages set thread_id=${pruned},in_reply_to=${pruned},source_meta='{}' where id=${id}`)
    return { value: undefined, changed: true }
  })
  const before = snapshot(db)
  const status = mail.query({ ...query(db), op: "status", input: { messageId: id, max: 1, afterPosition: null } }, NOW)
  assert.ok(status.op === "status")
  assert.equal(status.data.message.preview, "preview line")
  assert.equal(status.data.remaining, 1)
  assert.equal(status.data.nextPosition, 0)
  const second = mail.query({ ...query(db), op: "status", input: { messageId: id, max: 1, afterPosition: status.data.nextPosition } }, NOW)
  assert.ok(second.op === "status")
  assert.equal(second.data.receipts[0]?.receipt, null)
  const thread = mail.query({ ...query(db), op: "thread", input: { messageId: pruned, max: 1, headersOnly: false, after: null } }, NOW)
  assert.ok(thread.op === "thread")
  assert.equal(thread.data.creatorSessionId, null)
  assert.deepEqual(thread.data.messages.map((message) => message.messageId), [id])
  assert.deepEqual(snapshot(db), before)
  const reply = mail.execute({ ...common(db), op: "reply", input: { actor: BOB, targets: [ALICE], body: "still works", priority: "normal", replyExpected: false,
    replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: id, audience: "sender" } }, NOW)
  assert.ok(reply.result.op === "reply")
  assert.equal(reply.result.data.message.threadId, pruned)
  assert.equal(reply.result.data.message.creatorSessionId, null)
})

test("closed requests and queries refuse malformed input without durable changes", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const base = send(db, "hello")
  const before = snapshot(db)
  for (const value of [
    { ...base, extra: true }, { ...base, input: { ...base.input, extra: true } },
    { ...base, input: { ...base.input, body: "hello " } }, { ...base, input: { ...base.input, body: "\ud800" } },
    { ...base, input: { ...base.input, targets: [BOB, BOB] } }, { ...base, caller: { mode: "native" } },
  ]) assert.throws(() => mail.execute(value, NOW), OperationError)
  refuses(() => mail.query({ ...query(db), op: "inbox", input: { actor: BOB, extra: true } }, NOW), "UNKNOWN_FIELD")
  refuses(() => mail.query({ ...query(db), op: "inbox", input: { actor: { ...BOB, sessionId: SESSION } } }, NOW), "UNKNOWN_ACTOR")
  assert.deepEqual(snapshot(db), before)
})

test("signed imported cursor remains valid after prior page was ACKed", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const firstId = sent(mail.execute(send(db, "negative sequence"), NOW))
  const secondId = sent(mail.execute(send(db, "zero sequence"), NOW))
  db.write((tx) => {
    tx.run(sql`update receipts set source_record='{}',mailbox_seq=-2 where message_id=${firstId}`)
    tx.run(sql`update receipts set source_record='{}',mailbox_seq=0 where message_id=${secondId}`)
    return { value: undefined, changed: true }
  })
  const selection: QueryV1 = { ...query(db), op: "peek", input: { actor: BOB, max: 1, latest: false,
    only: null, from: null, headersOnly: true, after: null } }
  const page = mail.query(selection, NOW)
  assert.ok(page.op === "peek")
  assert.equal(page.data.next?.seq, -2)
  mail.execute({ ...common(db), op: "ack", input: { actor: BOB, messageId: firstId, note: null, audit: null } }, NOW)
  const before = snapshot(db)
  const next = mail.query({ ...selection, input: { ...selection.input, after: page.data.next } }, NOW)
  assert.ok(next.op === "peek")
  assert.deepEqual(next.data.items.map((item) => item.message.messageId), [secondId])
  assert.equal(next.data.matching, 1)
  assert.equal(next.data.next, null)
  assert.deepEqual(snapshot(db), before)
})

test("failed retained-result insert rolls back new message, receipt, sequence and replacement together", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const original = send(db, "original", [BOB, CAROL])
  original.input.replaceKey = "same"
  mail.execute(original, NOW)
  const request = send(db, "replacement")
  request.input.replaceKey = "same"
  const before = snapshot(db)
  // Test-owned fault on the actual product transaction, after domain effects, before result publication.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
  const prepare = DatabaseSync.prototype.prepare
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("insert into \"operation_results\"")) throw new Error("injected retained result failure")
    return prepare.call(this, statement)
  })
  assert.throws(() => mail.execute(request, NOW))
  mock.mock.restore()
  assert.deepEqual(snapshot(db), before)
  assert.equal(mail.lookup(request.requestId, db.incarnation), null)
  assert.equal(mail.execute(request, NOW).outcome, "committed")
})

test("neutral paging stops before oversized next body and streams that whole body on its own page", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const first = sent(mail.execute(send(db, "first"), NOW))
  const second = sent(mail.execute(send(db, "historical second"), EXPIRED))
  const body = "x".repeat(8 * 1_048_576 + 1)
  db.write((tx) => {
    tx.run(sql`update messages set body=${body},body_bytes=${Buffer.byteLength(body)},body_sha256=${createHash("sha256").update(body).digest("hex")},
      source_meta='{}' where id=${second}`)
    return { value: undefined, changed: true }
  })
  const before = snapshot(db)
  const request: QueryV1 = { ...query(db), op: "peek", input: { actor: BOB, max: 10, latest: false,
    only: null, from: null, headersOnly: false, after: null } }
  const page = mail.query(request, EXPIRED)
  assert.ok(page.op === "peek")
  assert.equal(page.kind, "snapshot")
  assert.deepEqual(page.data.items.map((item) => item.message.messageId), [first])
  assert.equal(page.data.remaining, 1)
  const next = mail.query({ ...request, input: { ...request.input, after: page.data.next } }, EXPIRED)
  assert.ok(next.op === "peek")
  assert.equal(next.kind, "body-refs")
  assert.deepEqual(next.data.items.map((item) => item.message.messageId), [second])
  assert.equal(next.data.remaining, 0)
  assert.equal(next.data.next, null)
  assert.deepEqual(snapshot(db), before)
  const readFirst = mail.execute(read(db), EXPIRED)
  assert.ok(readFirst.result.op === "read")
  assert.deepEqual(readFirst.result.data.items.map((item) => item.message.messageId), [first])
  assert.equal(readFirst.result.data.remaining, 1)
  const readSecond = mail.execute(read(db), EXPIRED)
  assert.equal(readSecond.result.kind, "body-refs")
})

test("reply thread audience deduplicates history in first-occurrence order", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const root = sent(mail.execute(send(db, "root", [BOB, CAROL]), NOW))
  const options = { actor: BOB, targets: [ALICE, CAROL], body: "thread reply", priority: "normal", replyExpected: false,
    replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: root, audience: "thread" } as const
  const answer = mail.execute({ ...common(db), op: "reply", input: options }, NOW)
  assert.ok(answer.result.op === "reply")
  assert.deepEqual(answer.result.data.message.recipients.map((actor) => actor.teammateId), [ALICE.teammateId, CAROL.teammateId])
  const second = mail.execute({ ...common(db), op: "reply", input: { ...options, actor: CAROL, targets: [ALICE, BOB] } }, EXPIRED)
  assert.ok(second.result.op === "reply")
  assert.deepEqual(second.result.data.message.recipients.map((actor) => actor.teammateId), [ALICE.teammateId, BOB.teammateId])
})

for (const first of ["read", "cancel"] as const) test(`${first}-first arbitration preserves both legal receipt outcomes`, LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const id = sent(mail.execute(send(db, "race", [BOB, CAROL]), NOW))
  const reader = read(db)
  reader.input.audit = { session: "Beta", window: "Bob" }
  const cancel: RequestV1 = { ...common(db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [id] },
    audit: { session: "Alpha", window: "Alice" }, previousRequestId: null } }
  const a = mail.execute(first === "read" ? reader : cancel, NOW)
  const b = mail.execute(first === "read" ? cancel : reader, EXPIRED)
  const readResult = a.result.op === "read" ? a.result : b.result
  const cancelResult = a.result.op === "cancel" ? a.result : b.result
  assert.ok(readResult.op === "read" && cancelResult.op === "cancel")
  assert.equal(readResult.data.items.length, first === "read" ? 1 : 0)
  assert.equal(readResult.data.cancelled, first === "cancel" ? 1 : 0)
  assert.deepEqual(cancelResult.data.items.map((item) => [item.recipientId, item.state, item.changed]), [
    [BOB.teammateId, first === "read" ? "read" : "cancelled", first === "cancel"], [CAROL.teammateId, "cancelled", true],
  ])
  const facts = db.read((tx) => tx.get(sql`select state,read_at,read_by_window,cancelled_at,cancelled_by_window from receipts
    where message_id=${id} and recipient_id=${BOB.teammateId}`))
  assert.deepEqual(facts, first === "read"
    ? { state: "read", read_at: NOW, read_by_window: "Bob", cancelled_at: null, cancelled_by_window: null }
    : { state: "cancelled", read_at: null, read_by_window: null, cancelled_at: NOW, cancelled_by_window: "Alice" })
  const before = snapshot(db)
  assert.equal(mail.execute(reader, EXPIRED).resultText, readResult === a.result ? a.resultText : b.resultText)
  assert.equal(mail.execute(cancel, EXPIRED).resultText, cancelResult === a.result ? a.resultText : b.resultText)
  assert.deepEqual(snapshot(db), before)
})

for (const delta of [-1, 0, 1]) test(`TTL boundary ${delta}ms preserves observation and first transition facts`, LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const request = send(db, "TTL boundary", [BOB, CAROL])
  request.input.ttlSeconds = 1
  const id = sent(mail.execute(request, NOW))
  const time = new Date(new Date(EXPIRED).getTime() + delta).toISOString()
  const before = snapshot(db)
  const inbox = mail.query({ ...query(db), op: "inbox", input: { actor: BOB } }, time)
  assert.ok(inbox.op === "inbox")
  assert.equal(inbox.data.counts.unread, 1)
  assert.equal(inbox.data.eligibleUnread, delta < 0 ? 1 : 0)
  const peek = mail.query({ ...query(db), op: "peek", input: { actor: BOB, max: 10, latest: false, only: null,
    from: null, headersOnly: false, after: null } }, time)
  assert.ok(peek.op === "peek")
  assert.equal(peek.data.items.length, delta < 0 ? 1 : 0)
  assert.deepEqual(snapshot(db), before)
  const result = mail.execute(read(db), time)
  assert.ok(result.result.op === "read")
  assert.equal(result.result.data.items.length, delta < 0 ? 1 : 0)
  assert.equal(mail.settleExpired(time), delta < 0 ? 0 : 2)
  const rows = db.read((tx) => tx.all(sql`select recipient_id,state,read_at,superseded_at,superseded_by from receipts where message_id=${id} order by recipient_id`))
  assert.deepEqual(rows, delta < 0 ? [
    { recipient_id: BOB.teammateId, state: "read", read_at: time, superseded_at: null, superseded_by: null },
    { recipient_id: CAROL.teammateId, state: "unread", read_at: null, superseded_at: null, superseded_by: null },
  ] : [
    { recipient_id: BOB.teammateId, state: "superseded", read_at: null, superseded_at: time, superseded_by: null },
    { recipient_id: CAROL.teammateId, state: "superseded", read_at: null, superseded_at: time, superseded_by: null },
  ])
})

test("expiry settlement commit failure rolls back receipt facts and counter", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const request = send(db, "expiry rollback", [BOB, CAROL])
  request.input.ttlSeconds = 1
  mail.execute(request, NOW)
  const before = snapshot(db)
  // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
  const prepare = DatabaseSync.prototype.prepare
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
    if (statement.trim().toLowerCase() === "commit") throw new Error("injected settlement commit failure")
    return prepare.call(this, statement)
  })
  assert.throws(() => mail.settleExpired(EXPIRED))
  mock.mock.restore()
  assert.deepEqual(snapshot(db), before)
  assert.equal(mail.settleExpired(EXPIRED), 2)
})

for (const audience of ["sender", "receiver", "both", "thread"] as const) test(`reply ${audience} preserves cross-session root and ordered audience`, LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const rootRequest = send(db, "root", [BOB, CAROL])
  rootRequest.input.subject = "Root subject"
  const root = sent(mail.execute(rootRequest, NOW))
  const targets = audience === "sender" ? [ALICE] : audience === "receiver" ? [CAROL] : [ALICE, CAROL]
  const reply: RequestV1 = { ...common(db), op: "reply", input: { actor: BOB, targets, body: "cross-session reply",
    priority: "urgent", replyExpected: false, replaceKey: null, ttlSeconds: 60, audit: null, inReplyTo: root, audience } }
  const answer = mail.execute(reply, NOW)
  assert.ok(answer.result.op === "reply")
  assert.deepEqual(answer.result.data.message.recipients.map(({ sessionId, teammateId }) => ({ sessionId, teammateId })), targets)
  assert.equal(answer.result.data.message.creatorSessionId, SESSION)
  assert.equal(answer.result.data.message.threadId, root)
  assert.equal(answer.result.data.message.subject, null)
  assert.equal(answer.result.data.message.inReplyTo, root)
  assert.equal(answer.result.data.message.priority, "urgent")
  assert.equal(answer.result.data.message.replyExpected, false)
  assert.equal(answer.result.data.message.expiresAt, "2026-10-23T12:01:00.000Z")
  assert.equal(db.read((tx) => tx.get<{ state: string }>(sql`select state from receipts where message_id=${root} and recipient_id=${BOB.teammateId}`))?.state, "unread")
  const before = snapshot(db)
  assert.equal(mail.execute(reply, EXPIRED).resultText, answer.resultText)
  assert.deepEqual(snapshot(db), before)
})

test("explicit broadcast retains field values and audience after later labels and thread growth", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const message = send(db, "broadcast body", [CAROL, BOB])
  const request: RequestV1 = { ...common(db), op: "broadcast", input: { ...message.input, audience: "explicit", subject: "Subject", priority: "urgent", replyExpected: false } }
  const first = mail.execute(request, NOW)
  assert.ok(first.result.op === "broadcast")
  assert.equal(first.result.data.message.kind, "broadcast")
  assert.equal(first.result.data.message.subject, "Subject")
  assert.equal(first.result.data.message.priority, "urgent")
  assert.equal(first.result.data.message.replyExpected, false)
  assert.deepEqual(first.result.data.receipts.map((receipt) => receipt.recipientId), [CAROL.teammateId, BOB.teammateId])
  db.write((tx) => {
    tx.run(sql`update teammates set name='Bobby',name_key='bobby' where id=${BOB.teammateId}`)
    return { value: undefined, changed: true }
  })
  mail.execute({ ...common(db), op: "reply", input: { actor: BOB, targets: [ALICE, CAROL], body: "later reply",
    priority: "normal", replyExpected: true, replaceKey: null, ttlSeconds: null, audit: null,
    inReplyTo: first.result.data.message.messageId, audience: "both" } }, EXPIRED)
  const before = snapshot(db)
  assert.equal(mail.execute(request, EXPIRED).resultText, first.resultText)
  assert.deepEqual(snapshot(db), before)
})

test("replacement never rewrites read, ACKed, cancelled, or overdue unread receipts", LIMIT, async(t) => {
  const { db, mail } = await fixture(t)
  const ids: string[] = []
  for (const state of ["read", "acked", "cancelled", "expired"] as const) {
    const request = send(db, state, [BOB, CAROL])
    request.input.replaceKey = state
    if (state === "expired") request.input.ttlSeconds = 1
    const id = sent(mail.execute(request, NOW))
    ids.push(id)
    if (state === "read") mail.execute({ ...read(db), input: { ...read(db).input, only: [id] } }, NOW)
    if (state === "acked") mail.execute({ ...common(db), op: "ack", input: { actor: BOB, messageId: id, note: "first", audit: null } }, NOW)
    if (state === "cancelled") mail.execute({ ...common(db), op: "cancel", input: { actor: ALICE, selection: { kind: "ids", messageIds: [id] }, audit: null, previousRequestId: null } }, NOW)
    const facts = db.read((tx) => tx.all(sql`select * from receipts where message_id=${id} order by recipient_id`))
    const next = send(db, "replacement", [BOB])
    next.input.replaceKey = state
    const result = mail.execute(next, EXPIRED)
    assert.ok(result.result.op === "send")
    assert.deepEqual(result.result.data.replaced, [])
    assert.deepEqual(db.read((tx) => tx.all(sql`select * from receipts where message_id=${id} order by recipient_id`)), facts)
  }
  assert.equal(ids.length, 4)
})

for (const op of ["send", "reply", "broadcast", "read", "ack", "ack-all", "cancel", "replace"] as const) {
  for (const cut of ["result", "commit"] as const) test(`${op} fault before ${cut} rolls back all operation effects`, LIMIT, async(t) => {
    const { db, mail } = await fixture(t)
    const rootRequest = send(db, "seed", [BOB, CAROL])
    rootRequest.input.replaceKey = "key"
    const root = sent(mail.execute(rootRequest, NOW))
    let request: RequestV1
    switch (op) {
      case "send": case "replace":
        request = send(db, "new", [BOB, CAROL])
        if (op === "replace") request.input.replaceKey = "key"
        break
      case "reply": request = { ...common(db), op, input: { actor: BOB, targets: [ALICE], body: "reply", priority: "normal",
        replyExpected: true, replaceKey: null, ttlSeconds: null, audit: null, inReplyTo: root, audience: "sender" } }; break
      case "broadcast": request = { ...common(db), op, input: { ...send(db, "broadcast", [BOB, CAROL]).input, audience: "explicit" } }; break
      case "read": request = read(db); break
      case "ack": request = { ...common(db), op, input: { actor: BOB, messageId: root, note: "ack", audit: null } }; break
      case "ack-all": request = { ...common(db), op, input: { actor: BOB, note: "all", audit: null, previousRequestId: null } }; break
      case "cancel": request = { ...common(db), op, input: { actor: ALICE, selection: { kind: "ids", messageIds: [root] }, audit: null, previousRequestId: null } }; break
    }
    const before = snapshot(db)
    let resultInserted = false
    // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
    const prepare = DatabaseSync.prototype.prepare
    const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
      if (statement.startsWith("insert into \"operation_results\"")) {
        if (cut === "result") throw new Error("injected before result")
        resultInserted = true
      }
      if (cut === "commit" && resultInserted && statement.trim().toLowerCase() === "commit") throw new Error("injected before commit")
      return prepare.call(this, statement)
    })
    assert.throws(() => mail.execute(request, NOW))
    mock.mock.restore()
    assert.equal(resultInserted, cut === "commit")
    assert.deepEqual(snapshot(db), before)
    assert.equal(mail.lookup(request.requestId, db.incarnation), null)
    assert.equal(mail.execute(request, NOW).outcome, "committed")
  })
}

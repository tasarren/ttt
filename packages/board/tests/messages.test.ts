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
  return db.read((tx) => Object.fromEntries(["threads", "messages", "message_recipients", "receipts", "mailbox_sequences", "operation_results", "operation_result_bodies", "store_meta"]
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

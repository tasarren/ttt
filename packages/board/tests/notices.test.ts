import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test } from "vitest"

import { MailboxOperations, openWriter } from "../src/index.ts"
import type { ActorRef, BindingNotice, WaitContext } from "../src/index.ts"

const NOW = "2026-11-11T12:00:00.000Z"
const S = "00000000-0000-4000-8000-0000000000a1"
const [ALICE, BOB, CAROL] = ["b1", "b2", "b3"].map((n) => ({ sessionId: S, teammateId: `00000000-0000-4000-8000-0000000000${n}` })) as [ActorRef, ActorRef, ActorRef]
const [BA, BB, BS] = ["c1", "c2", "c3"].map((n) => `00000000-0000-4000-8000-0000000000${n}`) as [string, string, string]

test("ACC-26 scoped, receipt-neutral notices across three bindings, two recipients and mixed threads", async(t) => {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-notices-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.onTestFinished(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  db.write((tx) => {
    // Alice and Bob hold active bindings; Carol's binding was replaced, so it is stale.
    for (const [a, name, binding, active] of [[ALICE, "Alice", BA, 1], [BOB, "Bob", BB, 1], [CAROL, "Carol", BS, 0]] as const) {
      tx.run(sql`insert or ignore into sessions values (${S},'S','s',${NOW})`)
      tx.run(sql`insert into teammates values (${a.teammateId},${S},${name},${name.toLowerCase()},'tmux',${NOW})`)
      tx.run(sql`insert into runtime_bindings (id, teammate_id, kind, descriptor, active, created_at) values (${binding},${a.teammateId},'tmux',${binding},${active},${NOW})`)
    }
    return { value: undefined, changed: true }
  })
  const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
  const uptime = { s: 1000 }
  const ctx = (socket: string, live: string[] = [socket]): WaitContext => ({ clock: { bootId: "b", uptimeMs: uptime.s * 1000, wallMs: Date.parse(NOW) + 5000 }, socket, live })
  const head = () => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: "a".repeat(64), caller: { mode: "explicit" } })
  const run = (op: string, input: object, c = ctx("x")): Record<string, unknown> => mail.execute({ ...head(), op, input }, NOW, c).result.data
  const message = { body: "hi", subject: null, priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null }
  const send = (actor: ActorRef, targets: ActorRef[], extra: object = {}) => (run("send", { ...message, actor, targets, ...extra })["message"] as { messageId: string }).messageId
  const t1 = send(CAROL, [ALICE, BOB])
  const t2 = send(CAROL, [ALICE])
  const t3 = send(BOB, [ALICE])
  send(CAROL, [ALICE], { ttlSeconds: 1 }) // expired at the lookup clock, yet still stored unread
  const notices = (c: WaitContext, bindings = [BA, BB, BS], max = 2): BindingNotice[] => {
    const result = mail.query({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: "notices", input: { bindings, max } }, NOW, c)
    assert.equal(result.op, "notices")
    return result.data.bindings
  }
  const alice = (c: WaitContext) => notices(c, [BA], 100)[0] as Extract<BindingNotice, { state: "active" }>
  const facts = () => db.read((tx) => tx.all(sql`select r.*, (select write_count from store_meta) as w from receipts r order by message_id, recipient_id`))

  // Scope before limits: four stored unread, the expired one excluded, two of three threads shown, omission counted.
  const before = facts()
  const first = notices(ctx("x"))
  assert.deepEqual(first.map((b) => b.state), ["active", "active", "stale"], "an inactive binding is stale, never empty")
  const [a, b] = first as Extract<BindingNotice, { state: "active" }>[]
  assert.deepEqual([a!.eligible, a!.suppressed, a!.remainingThreads, a!.threads.map((x) => x.threadId)], [3, 0, 1, [t1, t2]])
  assert.deepEqual([b!.actor.teammateId, b!.eligible, b!.threads], [BOB.teammateId, 1, [{ threadId: t1, unread: 1, firstMessageId: t1 }]])
  assert.deepEqual(notices(ctx("x")), first, "repeated lookup returns the same current snapshot")
  assert.deepEqual(facts(), before, "lookup changes no receipt and no write counter")

  // A live thread wait covers only its own thread; a dead socket covers nothing.
  const { subject: _, ...reply } = message
  run("reply", { ...reply, actor: ALICE, targets: [CAROL], inReplyTo: t2, audience: "sender", wait: { waitId: randomUUID(), seconds: 60 } }, ctx("a"))
  assert.deepEqual([alice(ctx("x", ["a"])).suppressed, alice(ctx("x", ["a"])).threads.map((x) => x.threadId)], [1, [t1, t3]])
  assert.deepEqual(notices(ctx("x", ["a"]), [BB]), [b], "another teammate stays uncovered")
  assert.equal(alice(ctx("x", [])).suppressed, 0, "a disconnected claim exposes its mail at the next lookup")

  // An any-mail wait covers everything while live and unexpired; its deadline ends the cover.
  run("wait", { actor: ALICE, waitId: randomUUID(), timeoutSeconds: 30, policy: { seconds: 120, maxSeconds: 300, maxIdle: 5 } }, ctx("w"))
  assert.deepEqual([alice(ctx("x", ["w"])).eligible, alice(ctx("x", ["w"])).suppressed, alice(ctx("x", ["w"])).threads], [0, 3, []])
  uptime.s += 31
  assert.equal(alice(ctx("x", ["a", "w"])).suppressed, 1, "an expired any-mail wait suppresses nothing; the thread wait still covers its thread")
  uptime.s += 60
  assert.equal(alice(ctx("x", ["a", "w"])).suppressed, 0)

  // The notice and the read that follows share one eligibility rule under the same clock.
  const read = run("read", { actor: BOB, max: 10, latest: false, only: null, audit: null }, ctx("x"))
  assert.deepEqual((read["items"] as { message: { messageId: string } }[]).map((item) => item.message.messageId), [t1])
  assert.deepEqual(notices(ctx("x"), [BB])[0], { bindingId: BB, state: "active", actor: b!.actor, eligible: 0, suppressed: 0, threads: [], remainingThreads: 0 })
})

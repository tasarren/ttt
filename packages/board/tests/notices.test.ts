import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test } from "vitest"
import type { TestContext } from "vitest"

import { MailboxOperations, openWriter } from "../src/index.ts"
import type { ActorRef, BindingNotice, DeliveryJob, DeliveryResult, WaitContext } from "../src/index.ts"

const NOW = "2026-11-11T12:00:00.000Z"
const S = "00000000-0000-4000-8000-0000000000a1"
const [ALICE, BOB, CAROL] = ["b1", "b2", "b3"].map((n) => ({ sessionId: S, teammateId: `00000000-0000-4000-8000-0000000000${n}` })) as [ActorRef, ActorRef, ActorRef]
const [BA, BB, BS] = ["c1", "c2", "c3"].map((n) => `00000000-0000-4000-8000-0000000000${n}`) as [string, string, string]

/** Alice and Bob hold active bindings; Carol's binding was replaced, so it is stale. */
async function scenario(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-notices-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.onTestFinished(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  db.write((tx) => {
    for (const [a, name, binding, active] of [[ALICE, "Alice", BA, 1], [BOB, "Bob", BB, 1], [CAROL, "Carol", BS, 0]] as const) {
      tx.run(sql`insert or ignore into sessions values (${S},'S','s',${NOW})`)
      tx.run(sql`insert into teammates (id, session_id, name, name_key, origin, created_at) values (${a.teammateId},${S},${name},${name.toLowerCase()},'tmux',${NOW})`)
      tx.run(sql`insert into runtime_bindings (id, teammate_id, kind, descriptor, active, created_at) values (${binding},${a.teammateId},'tmux',${binding},${active},${NOW})`)
    }
    return { value: undefined, changed: true }
  })
  const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
  const uptime = { s: 1000 }
  const wall = { ms: Date.parse(NOW) + 5000 }
  const ctx = (socket: string, live: string[] = [socket]): WaitContext => ({ clock: { bootId: "b", uptimeMs: uptime.s * 1000, wallMs: wall.ms }, socket, live })
  const head = () => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: "a".repeat(64), caller: { mode: "explicit" } })
  const run = (op: string, input: object, c = ctx("x")): Record<string, unknown> => mail.execute({ ...head(), op, input }, new Date(c.clock.wallMs - 5000).toISOString(), c).result.data
  const message = { body: "hi", subject: null, priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null }
  const send = (actor: ActorRef, targets: ActorRef[], extra: object = {}) => (run("send", { ...message, actor, targets, ...extra })["message"] as { messageId: string }).messageId
  return { db, mail, uptime, wall, ctx, run, message, send }
}

test("ACC-26 scoped, receipt-neutral notices across three bindings, two recipients and mixed threads", async(t) => {
  const { db, mail, uptime, ctx, run, message, send } = await scenario(t)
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

test("ACC-27 writer-owned delivery work keeps original batch times and completes only exact current attempts", async(t) => {
  const { db, mail, wall, ctx, run, send } = await scenario(t)
  const T = Date.parse(NOW)
  const at = (ms: number) => { wall.ms = T + 5000 + ms }
  const job = (value: DeliveryJob, live: string[] = []) => mail.delivery(value, ctx("delivery", live))
  const claim = (live: string[] = []) => job({ op: "claim", windows: { seconds: 60, overrides: { Alice: 10 } }, recipients: 4, panes: true, wake: true }, live) as Extract<DeliveryResult, { op: "claim" }>
  const rows = () => db.read((tx) => tx.all<{ message_id: string; batch_ms: number; retry_ms: number | null; token: string | null }>(sql`select message_id, batch_ms, retry_ms, token from deliveries where recipient_id=${ALICE.teammateId} order by batch_ms, message_id`))
  const receipt = (id: string) => db.read((tx) => tx.get<{ state: string; notified_at: string | null }>(sql`select state, notified_at from receipts where message_id=${id} and recipient_id=${ALICE.teammateId}`))

  at(0)
  const m1 = send(CAROL, [ALICE], { replaceKey: "k" })
  at(3000)
  // The replacement joins the batch captured before it superseded m1; urgent work is due at once.
  const m2 = send(CAROL, [ALICE], { replaceKey: "k" })
  const u = send(BOB, [ALICE], { priority: "urgent" })
  const first = claim()
  assert.deepEqual([first.attempts.map((a) => [a.refs, a.urgent, a.bindingId]), first.nextMs], [[[[u], true, BA]], T + 10_000])
  assert.deepEqual(rows().map((r) => [r.message_id, r.batch_ms]), [[m2, T], [u, T + 3000]], "superseded m1 work is gone, m2 keeps batch T")
  assert.ok(!rows().some((r) => r.message_id === m1))
  const urgent = first.attempts[0]!
  assert.deepEqual(claim().attempts, [], "one in-flight attempt per recipient")

  // Exact attempt: another binding is a stale no-op; an unclaimed reference refuses; failure keeps batch time.
  assert.deepEqual(job({ op: "finish", token: urgent.token, bindingId: BB, accepted: [u], rest: "drop" }), { op: "finish", completed: 0, retried: 0, dropped: 0 })
  assert.throws(() => job({ op: "finish", token: urgent.token, bindingId: BA, accepted: [m2], rest: "drop" }), /INVALID_REQUEST/)
  job({ op: "finish", token: urgent.token, bindingId: BA, accepted: [], rest: "retry" })
  assert.deepEqual(rows().map((r) => [r.batch_ms, r.retry_ms, r.token]), [[T, null, null], [T + 3000, T + 8100, null]])

  // A reference read mid-flight is absent-tolerant: its sibling still completes and nothing retries.
  at(10_000)
  const second = claim().attempts[0]!
  assert.deepEqual(second.refs, [u, m2])
  run("read", { actor: ALICE, max: 10, latest: false, only: [u], audit: null })
  assert.deepEqual(job({ op: "finish", token: second.token, bindingId: BA, accepted: second.refs, rest: "drop" }), { op: "finish", completed: 2, retried: 0, dropped: 0 })
  assert.deepEqual([receipt(m2), receipt(u)?.notified_at, rows()], [{ state: "unread", notified_at: new Date(T + 15_000).toISOString() }, null, []], "notified never reads; read work is never notified")

  // A live wait suppresses without moving times; a replaced binding cannot complete its old attempt.
  const m3 = send(CAROL, [ALICE])
  run("wait", { actor: ALICE, waitId: randomUUID(), timeoutSeconds: 300, policy: { seconds: 120, maxSeconds: 300, maxIdle: 5 } }, ctx("a"))
  at(30_000)
  const covered = claim(["a"])
  assert.deepEqual([covered.attempts, covered.nextMs], [[], T + 36_000], "covered due work rechecks each second")
  const third = claim().attempts[0]!
  assert.deepEqual(third.refs, [m3])
  db.write((tx) => {
    tx.run(sql`update runtime_bindings set active=0 where id=${BA}`)
    tx.run(sql`insert into runtime_bindings (id, teammate_id, kind, descriptor, active, created_at) values ('00000000-0000-4000-8000-0000000000c4',${ALICE.teammateId},'tmux','d2',1,${NOW})`)
    return { value: undefined, changed: true }
  })
  assert.deepEqual(job({ op: "finish", token: third.token, bindingId: BA, accepted: [m3], rest: "drop" }), { op: "finish", completed: 0, retried: 1, dropped: 0 })
  assert.equal(receipt(m3)?.notified_at, null)
  at(31_000)
  const fourth = claim().attempts[0]!
  assert.deepEqual([fourth.bindingId, fourth.descriptor, fourth.senders, fourth.unreadTotal], ["00000000-0000-4000-8000-0000000000c4", "d2", [{ name: "Carol", count: 1 }], 2])

  // Restart clears abandoned tokens; a receipt that left unread loses its work at the next claim.
  assert.deepEqual(job({ op: "reset" }), { op: "reset", cleared: 1 })
  run("read", { actor: ALICE, max: 10, latest: false, only: [m3], audit: null })
  claim()
  assert.deepEqual(rows(), [])
})

test("ACC-65 wake warnings fit the caller's byte budget, repeat none and skip a stale binding", async(t) => {
  const { run, send, wall } = await scenario(t)
  const ids = [send(ALICE, [BOB, CAROL]), send(ALICE, [BOB])]
  send(CAROL, [ALICE])
  wall.ms += 20_000
  const warn = (actor: ActorRef, bindingId: string, maxBytes: number | null) =>
    (run("warnings", { actor, warnSeconds: 10, bindingId, maxBytes })["warnings"] as { messageId: string; recipient: { teammate: string } }[]).map((w) => `${w.messageId} ${w.recipient.teammate}`)
  assert.deepEqual(warn(CAROL, BS, null), [], "a replaced binding marks nothing")
  const line = Buffer.byteLength(`ttt: could not wake Bob for ${ids[0]}; it waits for Bob's next prompt\n`)
  assert.deepEqual([warn(ALICE, BA, 2 * line + 4), warn(ALICE, BA, 0), warn(ALICE, BA, null), warn(ALICE, BA, null)],
    [[`${ids[0]} Bob`, `${ids[0]} Carol`], [], [`${ids[1]} Bob`], []], "only whole lines that fit are marked; the rest come later, once")
})

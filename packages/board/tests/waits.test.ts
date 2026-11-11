import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test } from "vitest"
import type { TestContext } from "vitest"

import { MailboxOperations, OperationError, openWriter } from "../src/index.ts"
import type { ActorRef, BoardDatabase, OperationReply, WaitContext } from "../src/index.ts"

const NOW = "2026-11-10T12:00:00.000Z"
const S = "00000000-0000-4000-8000-0000000000a1"
const [ALICE, BOB, CAROL] = ["b1", "b2", "b3"].map((n) => ({ sessionId: S, teammateId: `00000000-0000-4000-8000-0000000000${n}` })) as [ActorRef, ActorRef, ActorRef]
const POLICY = { seconds: 120, maxSeconds: 300, maxIdle: 5 }

/** One store, three teammates, and a controllable daemon clock (seconds of uptime on boot "b"). */
async function waits(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-waits-"))
  const db: BoardDatabase = openWriter(join(home, "ttt.sqlite"))
  t.onTestFinished(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${S},'S','s',${NOW})`)
    for (const [a, n] of [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"]] as const) tx.run(sql`insert into teammates (id, session_id, name, name_key, origin, created_at) values (${a.teammateId},${S},${n},${n.toLowerCase()},'tmux',${NOW})`)
    return { value: undefined, changed: true }
  })
  const mail = new MailboxOperations(db, { configRevision: "a".repeat(64) })
  const clock = { s: 1000 }
  const ctx = (socket: string, live: string[] = [socket]): WaitContext => ({ clock: { bootId: "b", uptimeMs: clock.s * 1000, wallMs: clock.s * 1000 }, socket, live })
  const head = () => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: "a".repeat(64), caller: { mode: "explicit" } })
  const run = (op: string, input: object, c: WaitContext, request = { ...head(), op, input }): OperationReply => mail.execute(request, NOW, c)
  const data = (reply: OperationReply): Record<string, unknown> => reply.result.data
  return {
    db, clock, ctx, run, data,
    open: (actor: ActorRef, c: WaitContext, timeoutSeconds: number | null = null) => data(run("wait", { actor, waitId: randomUUID(), timeoutSeconds, policy: POLICY }, c)),
    send: (actor: ActorRef, targets: ActorRef[], c: WaitContext, wait: object | null = null) => run("send", { actor, targets, body: "hi", subject: null, priority: "normal",
      replyExpected: true, replaceKey: null, ttlSeconds: null, audit: null, ...wait === null ? {} : { wait } }, c),
    read: (actor: ActorRef, waitId: string, c: WaitContext, max = 10) => data(run("read", { actor, max, latest: false, only: null, audit: null, waitId }, c)),
    finish: (actor: ActorRef, waitId: string, outcome: string, c: WaitContext) => data(run("wait-finish", { actor, waitId, outcome }, c)),
    claim: (actor: ActorRef, waitId: string, c: WaitContext) => data(run("wait-claim", { actor, waitId }, c)),
    state: (id: string) => db.read((tx) => tx.get<{ state: string; claim: string | null; reason: string | null }>(sql`select state, claim, reason from waits where id=${id}`)),
  }
}
const code = (expected: string) => (error: unknown) => error instanceof OperationError && error.code === expected

test("ACC-25 idle ramp, cap, explicit bypass, stale streak and once-only timeouts", async(t) => {
  const w = await waits(t)
  const s = w.ctx("s")
  const durations: unknown[] = []
  for (let i = 0; i < 5; i++) {
    const opened = w.open(BOB, s)
    durations.push(opened["durationMs"])
    const id = opened["waitId"] as string
    assert.throws(() => w.finish(BOB, id, "timed-out", s), code("WAIT_ACTIVE"), "a timeout before the deadline is refused")
    w.clock.s += 300
    const first = w.finish(BOB, id, "timed-out", w.ctx("s"))
    assert.deepEqual(w.finish(BOB, id, "timed-out", w.ctx("s")), first, "a closed wait keeps its terminal outcome and streak")
  }
  assert.deepEqual(durations, [120_000, 180_000, 240_000, 300_000, 300_000])
  const cap = w.open(BOB, w.ctx("s"))
  assert.deepEqual([cap["outcome"], cap["deadline"], w.state(cap["waitId"] as string)], ["idle-exit", null, undefined], "idle cap retains no wait row")
  const explicit = w.open(BOB, w.ctx("s"), 7)
  assert.deepEqual([explicit["outcome"], explicit["policy"], explicit["durationMs"]], ["waiting", "explicit", 7_000])
  w.clock.s += 7
  w.finish(BOB, explicit["waitId"] as string, "timed-out", w.ctx("s"))
  assert.equal(w.open(BOB, w.ctx("s"))["outcome"], "idle-exit")
  w.clock.s += 301
  const stale = w.open(BOB, w.ctx("s"))
  assert.deepEqual([stale["outcome"], stale["durationMs"], stale["emptyStreak"]], ["waiting", 120_000, 0], "a stale streak counts as zero")
  w.clock.s += 120
  w.finish(BOB, stale["waitId"] as string, "timed-out", w.ctx("s"))
  assert.equal(w.open(BOB, w.ctx("s"))["outcome"], "idle-exit", "the stored count was kept and incremented")
  w.send(ALICE, [BOB], w.ctx("a"))
  const mail = w.open(BOB, w.ctx("s"))
  assert.equal(mail["outcome"], "waiting", "the cap admits a wait when unread mail exists")
  assert.equal((w.read(BOB, mail["waitId"] as string, w.ctx("s"))["items"] as unknown[]).length, 1)
  assert.equal(w.state(mail["waitId"] as string)?.state, "arrived")
  assert.equal(w.open(BOB, w.ctx("s"))["durationMs"], 120_000, "arrival resets the streak")
})

test("ACC-24/25 claims, linked reads, thread filter, terminal order and original-audience mutual refusal", async(t) => {
  const w = await waits(t)
  const any = w.open(BOB, w.ctx("b1"))["waitId"] as string
  assert.throws(() => w.claim(BOB, any, w.ctx("b2", ["b1", "b2"])), code("CLAIM_CONFLICT"), "one live claimant")
  assert.throws(() => w.read(BOB, any, w.ctx("b2", ["b1", "b2"])), code("WAIT_CLOSED"), "a foreign socket consumes nothing")
  assert.equal(w.claim(BOB, any, w.ctx("b2"))["generation"], 1, "a disconnected claim is reclaimed")
  assert.equal(w.claim(BOB, any, w.ctx("b2"))["generation"], 1, "same-socket claim is idempotent")
  assert.deepEqual(w.read(BOB, any, w.ctx("b2"))["empty"], true)
  assert.equal(w.state(any)?.state, "active", "an empty read keeps the wait")
  w.finish(BOB, any, "interrupted", w.ctx("b2"))
  w.send(CAROL, [BOB], w.ctx("c"))
  assert.throws(() => w.read(BOB, any, w.ctx("b2")), code("WAIT_CLOSED"), "interruption first: the later read consumes nothing")

  const a1 = randomUUID()
  w.send(CAROL, [ALICE], w.ctx("c"))
  const root = w.send(ALICE, [BOB], w.ctx("a"), { waitId: a1, seconds: 60 })
  assert.ok(root.result.op === "send" && root.result.data.wait?.durationMs === 60_000)
  assert.throws(() => w.send(BOB, [ALICE], w.ctx("b", ["a", "b"]), { waitId: randomUUID(), seconds: 60 }), code("MUTUAL_WAIT"))
  assert.equal(w.db.read((tx) => tx.get<{ n: number }>(sql`select count(*) as n from messages where sender_id=${BOB.teammateId}`))?.n, 0, "a refusal commits no message")
  w.send(CAROL, [ALICE], w.ctx("c", ["a", "c"]), { waitId: randomUUID(), seconds: 60 })
  w.open(ALICE, w.ctx("a2"))
  w.send(BOB, [ALICE], w.ctx("b", ["a2", "b"]), { waitId: randomUUID(), seconds: 60 })
  const reply = w.run("reply", { actor: BOB, targets: [ALICE], body: "re", priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null,
    inReplyTo: root.result.data.message.messageId, audience: "sender" }, w.ctx("b"))
  assert.ok(reply.result.op === "reply")
  const got = w.read(ALICE, a1, w.ctx("a"), 1)["items"] as { message: { messageId: string } }[]
  assert.deepEqual(got.map((i) => i.message.messageId), [reply.result.data.message.messageId], "the thread filter applies before max")
  assert.equal(w.finish(ALICE, a1, "interrupted", w.ctx("a"))["state"], "arrived", "an earlier arrival wins")

  const a2 = randomUUID()
  w.send(ALICE, [CAROL], w.ctx("a", ["a"]), { waitId: a2, seconds: 60 })
  const c1 = randomUUID()
  w.send(CAROL, [ALICE], w.ctx("c", ["c"]), { waitId: c1, seconds: 60 })
  const reclaimed = w.claim(ALICE, a2, w.ctx("a3", ["a3", "c"]))
  assert.deepEqual([reclaimed["state"], reclaimed["reason"]], ["interrupted", "MUTUAL_WAIT"], "reclaim rechecks the original audience")
  w.clock.s += 61
  assert.throws(() => w.read(CAROL, c1, w.ctx("c")), code("WAIT_CLOSED"), "an expired wait consumes nothing")
})

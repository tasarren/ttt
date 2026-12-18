import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import { test } from "vitest"
import type { TestContext } from "vitest"

import { OperationError } from "@ttt/core"
import type { ActorRef, OperationReply } from "@ttt/core"
import { MailboxScheduler } from "../src/index.ts"
import type { WaitContext } from "../src/index.ts"
import { CONFIG, head, scratchStore, seed } from "./fixture.ts"

const NOW = "2026-11-10T12:00:00.000Z"
const S = "00000000-0000-4000-8000-0000000000a1"
const [ALICE, BOB, CAROL] = ["b1", "b2", "b3"].map((n) => ({ sessionId: S, teammateId: `00000000-0000-4000-8000-0000000000${n}` })) as [ActorRef, ActorRef, ActorRef]
const POLICY = { seconds: 120, maxSeconds: 300, maxIdle: 5 }

/** One store, three teammates, and a controllable daemon clock (seconds of uptime on boot "b"). */
async function waits(t: TestContext) {
  const { db } = await scratchStore(t, "waits")
  seed(db, NOW, { [S]: "S" }, [[ALICE, "Alice"], [BOB, "Bob"], [CAROL, "Carol"]])
  const mail = new MailboxScheduler(db, { configRevision: CONFIG })
  const clock = { s: 1000 }
  const ctx = (socket: string, live: string[] = [socket]): WaitContext => ({ clock: { bootId: "b", uptimeMs: clock.s * 1000, wallMs: clock.s * 1000 }, socket, live })
  const run = (op: string, input: object, c: WaitContext, request = { ...head(db), op, input }): OperationReply => mail.execute(request, NOW, c)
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

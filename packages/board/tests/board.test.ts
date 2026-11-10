import assert from "node:assert/strict"
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll, test } from "vitest"

import { Board, MessageKind, MessagePriority, makeMessageId, messageDay } from "../src/index.ts"
import type { NotificationSummary, SendOptions } from "../src/index.ts"

const roots: string[] = []
afterAll(async() => { for (const root of roots) await rm(root, { recursive: true, force: true }) })
async function session(notifySeconds = 0): Promise<{ board: Board; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "ttt-board-"))
  roots.push(root)
  return { root, board: new Board({ sessionRoot: root, notifySeconds, notifyOverrides: { C: 7 }, lock: { timeoutMs: 2_000, staleMs: 60_000 } }) }
}
const NORMAL: SendOptions = { kind: MessageKind.Message, priority: MessagePriority.Normal, replyExpected: true }
const summary = (unread: number, read: number, acked: number, superseded: number, cancelled: number) => ({ unread, read, acked, superseded, cancelled })

test("JSON board round trip: send, peek, read, ack, reply thread, replace, cancel, ttl, prune", async() => {
  const { board } = await session()
  assert.equal(messageDay(makeMessageId(new Date("2026-09-02T17:33:55Z"))), "20260902")
  const root = await board.send("A", ["B", "C"], "hello", { ...NORMAL, subject: " launch " })
  assert.equal(root.message.subject, "launch")
  assert.equal((await board.read("B", { max: 10, peek: true, latest: false })).messages[0]?.body, "hello")
  assert.equal(await board.unreadCount("B"), 1, "peek keeps mail unread")
  const actor = { window: "X", session: "work" }
  assert.equal((await board.read("B", { max: 10, peek: false, latest: false, actor })).messages.length, 1)
  assert.deepEqual((await board.messageStatus(root.message.messageId)).receipts.map((r) => [r.recipient, r.state, r.readBy]), [["B", "read", actor], ["C", "unread", undefined]])
  const receipt = await board.ack("B", root.message.messageId, "  done ", actor)
  assert.deepEqual([receipt.state, receipt.ackNote, receipt.ackedBy], ["acked", "done", actor])
  const reply = await board.send("B", ["A"], "ok", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: root.message.messageId })
  assert.equal(reply.message.threadId, root.message.messageId)
  assert.deepEqual((await board.thread(reply.message.messageId)).map((m) => m.body), ["hello", "ok"])
  assert.deepEqual(await board.threadParticipants(reply.message.threadId), ["A", "B", "C"])
  await assert.rejects(board.send("B", ["A"], "x", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: root.message.messageId, subject: "x" }), /root only/)
  await assert.rejects(board.send("A", ["../x"], "hi", NORMAL), /target window name/)
  await assert.rejects(board.send("A", ["B"], "   ", NORMAL), /empty/)
  await board.send("A", ["B"], "status 1", { ...NORMAL, replaceKey: "s" })
  await board.send("D", ["B"], "status D", { ...NORMAL, replaceKey: "s" })
  await board.send("A", ["B"], "status 2", { ...NORMAL, replaceKey: "s" })
  assert.deepEqual((await board.read("B", { max: 10, peek: true, latest: false })).messages.map((m) => m.body), ["status D", "status 2"])
  assert.deepEqual((await board.messagesByReplaceKey("A", "s")).map((m) => m.body).sort(), ["status 1", "status 2"])
  const group = await board.send("A", ["B", "C"], "group", NORMAL)
  await board.read("C", { max: 10, peek: false, latest: false })
  await assert.rejects(board.cancel(group.message.messageId, "C"), /only the sender can cancel/)
  const cancelled = await board.cancel(group.message.messageId, "A")
  assert.deepEqual([cancelled.cancelled, cancelled.skipped], [["B"], [{ recipient: "C", state: "read" }]])
  await assert.rejects(board.ack("B", group.message.messageId), /cancelled/)
  const ttl = await board.send("A", ["B"], "ping", { ...NORMAL, ttlMs: 100 })
  await sleep(200)
  await assert.rejects(board.ack("B", ttl.message.messageId), /expired/)
  assert.deepEqual(await board.inboxSummary("B"), summary(2, 0, 1, 2, 1))
  assert.equal((await board.ackAll("B", "batch")).length, 2)
  await Promise.all(Array.from({ length: 6 }, (_, i) => board.send("A", ["E"], `m${String(i)}`, NORMAL)))
  assert.equal(await board.unreadCount("E"), 6, "concurrent sends serialize on the mailbox lock")
  assert.equal((await board.prune({ olderThanMs: 0, dryRun: true })).messages, 4, "terminal history only")
  await board.prune({ olderThanMs: 0, dryRun: false })
  assert.deepEqual(await board.inboxSummary("B"), summary(0, 0, 1, 0, 1))
  await assert.rejects(board.findMessage(ttl.message.messageId), /not found/)
})

test("wait/notify markers: one per burst, stale tokens, urgent push, presence, wait ramp, neutral observe", async() => {
  const { board, root } = await session(5)
  assert.deepEqual([board.notifyDelay("B"), board.notifyDelay("C")], [5, 7])
  const first = await board.send("A", ["B"], "one", NORMAL)
  assert.equal((await board.send("C", ["B"], "two", NORMAL)).notifications.length, 0, "burst reuses the pending marker")
  const token = first.notifications[0]!.token
  const delivered: NotificationSummary[] = []
  assert.equal(await board.deliverNotification("B", token, async(s) => { delivered.push(s) }), true)
  assert.deepEqual([delivered[0]!.newCount, delivered[0]!.senders], [2, [{ name: "A", count: 1 }, { name: "C", count: 1 }]])
  assert.equal(await board.deliverNotification("B", token, async() => assert.fail("stale")), false)
  assert.ok((await board.messageStatus(first.message.messageId)).receipts[0]!.notifiedAt)
  const again = await board.send("A", ["B"], "three", NORMAL)
  assert.equal(await board.cancelNotification("B", "wrong"), false)
  assert.equal(await board.cancelNotification("B", again.notifications[0]!.token), true)
  await writeFile(join(root, "state", "B.notification.json"), JSON.stringify({ token: "dead", target: "B", createdAt: new Date(Date.now() - 3_600_000).toISOString(), delaySeconds: 60 }))
  const rearmed = await board.send("A", ["B"], "four", NORMAL)
  assert.notEqual(rearmed.notifications[0]?.token, "dead", "a dead notifier's marker is replaced")
  const withdraw = await board.announcePresence("B", "any")
  assert.equal(await board.deliverNotification("B", rearmed.notifications[0]!.token, async() => assert.fail("waiter reads itself")), false)
  const quiet = await board.send("A", ["B"], "while waiting", NORMAL)
  assert.deepEqual([quiet.waiting, quiet.notifications.length], [["B"], 0])
  let pasted = 0
  const urgent = await board.send("A", ["B"], "stop", { ...NORMAL, priority: MessagePriority.Urgent })
  assert.equal(urgent.notifications.length, 0)
  await board.deliverUrgent(urgent.message, "B", async() => { pasted += 1 })
  assert.equal(pasted, 0, "an any-waiter wakes on the receipt")
  await withdraw()
  const other = await board.announcePresence("B", { threadId: "ttt-20000101-000000-00000000" })
  await board.deliverUrgent(urgent.message, "B", async() => { pasted += 1 })
  assert.equal(pasted, 1, "other-thread waiter still gets the paste")
  await other()
  await writeFile(join(root, "state", "B.waiting.json"), JSON.stringify({ pid: 2 ** 22 - 1, since: new Date().toISOString(), expect: "any" }))
  assert.equal(await board.presence("B"), undefined)
  await assert.rejects(access(join(root, "state", "B.waiting.json")), "dead presence removed")
  const ramp = { baseSeconds: 120, maxSeconds: 300 }
  for (let i = 0; i < 4; i += 1) await board.noteWait("B", true)
  assert.deepEqual(await board.waitTimeout("B", ramp), { seconds: 300, emptyStreak: 4 })
  await board.noteWait("B", false)
  assert.deepEqual(await board.waitTimeout("B", { ...ramp, explicitSeconds: 45 }), { seconds: 45, emptyStreak: 0 })
  await board.send("A", ["F"], "expired", { ...NORMAL, ttlMs: 50 })
  await sleep(100)
  const files = async() => {
    const rows = await readdir(root, { recursive: true, withFileTypes: true })
    return Promise.all(rows.filter((r) => r.isFile()).map(async(r) => [r.name, await readFile(join(r.parentPath, r.name), "utf8")]))
  }
  const before = await files()
  const state = await board.observe()
  assert.ok(state.receipts.some((r) => r.recipient === "F" && r.state === "unread"))
  assert.deepEqual(await files(), before, "observation writes nothing")
})

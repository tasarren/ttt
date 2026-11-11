/**
 * Secondary delivery primitives on a real private tmux server: exact-pane routing across same-named
 * sessions, GUI suppression, dead/lost targets, revalidation before paste, and abortable cancellation.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { canonicalJson } from "@ttt/board"
import { DEFAULT_TMUX_OPTIONS, Tmux, TmuxError, TmuxFailure, createRunner } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { Delivery, DeliveryKind, DeliveryStaleError } from "../src/daemon/delivery.ts"
import { ALICE, BOB, connect, dispose, seededHome, send, status, ttt } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const SERVERS: string[] = []
const TIMING = { sampleMs: 10, samples: 2, capMs: 500 }
const options: TmuxOptions = { ...DEFAULT_TMUX_OPTIONS, inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 }

afterAll(async() => {
  for (const socket of SERVERS) await raw(socket, "kill-server").catch(() => undefined)
})

async function raw(socket: string, ...args: string[]): Promise<string> {
  return (await exec("tmux", ["-L", socket, ...args])).stdout
}

/** Session A and B both own a window called MAIN, so a name can never choose the seat. */
async function twinServer(name: string): Promise<{ socket: string; tmux: Tmux; a: string; b: string }> {
  const socket = `ttt-delivery-${process.pid}-${name}`
  SERVERS.push(socket)
  await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "MAIN", "-x", "80", "-y", "24", "sh")
  await raw(socket, "new-session", "-d", "-s", "B", "-n", "MAIN", "-x", "80", "-y", "24", "sh")
  return {
    socket,
    tmux: new Tmux(options, createRunner({ socket })),
    a: (await raw(socket, "display-message", "-p", "-t", "A:MAIN", "#{pane_id}")).trim(),
    b: (await raw(socket, "display-message", "-p", "-t", "B:MAIN", "#{pane_id}")).trim(),
  }
}

async function screenOf(socket: string, pane: string): Promise<string> {
  return raw(socket, "capture-pane", "-p", "-t", pane)
}

test("delivery pastes only into the exact prepared pane, not the same-named seat", async() => {
  const { socket, tmux, a, b } = await twinServer("route")
  const delivery = new Delivery(tmux, TIMING)
  const prepared = await delivery.prepare(a)
  assert.equal(prepared.kind, DeliveryKind.Ready)
  assert.equal(prepared.evidence.pane.id, a)
  await delivery.deliver(prepared, "DELIVERY-MARK-A")
  await sleep(100)
  assert.match(await screenOf(socket, a), /DELIVERY-MARK-A/)
  assert.doesNotMatch(await screenOf(socket, b), /DELIVERY-MARK-A/)
})

test("a GUI seat is suppressed and never receives a paste", async() => {
  const { socket, tmux, a } = await twinServer("gui")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "set-option", "-p", "-t", a, "@ttt_gui", "1")
  const prepared = await delivery.prepare(a)
  assert.equal(prepared.kind, DeliveryKind.Gui)
  await delivery.deliver(prepared, "DELIVERY-MARK-GUI")
  await sleep(50)
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY-MARK-GUI/)
})

test("a dead pane refuses the paste and an absent pane refuses preparation", async() => {
  const { socket, tmux, a } = await twinServer("dead")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "set-option", "-p", "-t", a, "remain-on-exit", "on")
  await raw(socket, "send-keys", "-t", a, "exit", "Enter")
  await sleep(150)
  const prepared = await delivery.prepare(a)
  await assert.rejects(delivery.deliver(prepared, "DELIVERY-MARK-DEAD"), (error: unknown) => {
    assert.ok(error instanceof TmuxError)
    assert.equal(error.code, TmuxFailure.PaneDead)
    return true
  })
  await raw(socket, "kill-pane", "-t", a)
  await assert.rejects(delivery.prepare(a), /not in the verified inventory/)
})

test("a seat that moves after preparation refuses the paste", async() => {
  const { socket, tmux, a } = await twinServer("stale")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "new-window", "-d", "-t", "A:", "-n", "SPARE", "sh")
  const spareWindow = (await raw(socket, "display-message", "-p", "-t", "A:SPARE", "#{window_id}")).trim()
  const prepared = await delivery.prepare(a)
  await raw(socket, "join-pane", "-s", a, "-t", spareWindow)
  await assert.rejects(delivery.deliver(prepared, "DELIVERY-MARK-STALE"), (error: unknown) => {
    assert.ok(error instanceof DeliveryStaleError)
    return true
  })
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY-MARK-STALE/)
})

test("an aborted preparation stops before the paste", async() => {
  const { socket, tmux, a } = await twinServer("abort")
  const delivery = new Delivery(tmux, { sampleMs: 50, samples: 100, capMs: 5_000 })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(delivery.prepare(a, controller.signal), (error: unknown) => {
    assert.equal((error as Error).name, "AbortError")
    return true
  })
  await sleep(50)
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY/)
})

test("a missing tmux executable surfaces as a delivery failure", async() => {
  const tmux = new Tmux(options, async() => {
    throw Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" })
  })
  await assert.rejects(new Delivery(tmux, TIMING).prepare("%0"), (error: unknown) => {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOENT")
    return true
  })
})

test("ACC-26 through the daemon: a parked thread wait suppresses its notice until its socket closes", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const binding = randomUUID()
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${binding}','${ALICE.teammateId}','tmux','d','1','2026-11-11T00:00:00.000Z')`)
    db.close()
    const notice = async(socket: ReturnType<typeof connect>) => {
      socket.send({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation, op: "notices", input: { bindings: [binding], max: 10 } })
      const [found] = ((await socket.next()) as { result: { data: { bindings: { eligible: number; suppressed: number }[] } } }).result.data.bindings
      return [found?.eligible, found?.suppressed]
    }
    const bob = connect(home)
    bob.send({ ...send(store, "question"), op: "send", input: { ...send(store, "").input, actor: BOB, targets: [ALICE], body: "q" }, callId: randomUUID() })
    const asked = (await bob.next()) as { result: { data: { message: { messageId: string } } } }
    const alice = connect(home)
    const { subject: _, ...input } = send(store, "answer").input
    alice.send({ ...send(store, ""), op: "reply", input: { ...input, targets: [BOB], inReplyTo: asked.result.data.message.messageId, audience: "sender", wait: { waitId: randomUUID(), seconds: 60 } }, callId: randomUUID() })
    const replied = await alice.next()
    assert.equal(replied["outcome"], "committed", JSON.stringify(replied))
    const observer = connect(home)
    assert.deepEqual(await notice(observer), [0, 1], "the live claim covers its thread")
    alice.end()
    await sleep(100)
    assert.deepEqual(await notice(observer), [1, 0], "disconnect exposes the mail at the next lookup")
    for (const s of [bob, observer]) s.end()
  } finally { await dispose(home) }
})

test("ACC-27/ACC-23 through the daemon: a due batch pastes once into the bound seat; a lost seat retries without starving it", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a } = await twinServer("daemon")
  try {
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, tmux: { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 } }))
    const { server, session, pane } = await tmux.identity.evidence(a)
    const seat = canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane })
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    // Alice is bound to pane A; Bob's binding names a pane that no longer exists.
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${randomUUID()}','${ALICE.teammateId}','tmux','${seat}',1,'2026-11-11T00:00:00.000Z'),
      ('${randomUUID()}','${BOB.teammateId}','tmux','${seat.replace(`"${pane.id}"`, "\"%999\"")}',1,'2026-11-11T00:00:00.000Z')`)
    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const peer = connect(home)
    peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: BOB, targets: [ALICE], body: "q" } })
    peer.send({ ...send(store, "to bob"), callId: randomUUID() })
    for (let n = 0; n < 2; n++) assert.equal((await peer.next())["outcome"], "committed")
    peer.end()
    const row = (to: string) => ({ ...db.prepare(`select state, notified_at as notified, (select attempts from deliveries d where d.message_id=r.message_id and d.recipient_id=r.recipient_id) as attempts
      from receipts r where recipient_id=? `).get(to) }) as { state: string; notified: string | null; attempts: number | null }
    for (const deadline = Date.now() + 10_000; row(ALICE.teammateId).notified === null && Date.now() < deadline;) await sleep(100)
    assert.match(await screenOf(socket, a), /ttt: 1 new from Bob\(1\); 1 unread\. Run: ttt read/)
    assert.deepEqual(row(ALICE.teammateId), { state: "unread", notified: row(ALICE.teammateId).notified, attempts: null }, "notified, never read")
    for (const deadline = Date.now() + 5000; (row(BOB.teammateId).attempts ?? 0) < 2 && Date.now() < deadline;) await sleep(100)
    assert.deepEqual([row(BOB.teammateId).notified, row(BOB.teammateId).attempts! >= 2], [null, true], "the lost seat retries with backoff")
    await sleep(1500)
    assert.equal((await screenOf(socket, a)).match(/1 new from Bob/g)?.length, 1, "the completed batch is never pasted again")
    db.close()
  } finally { await dispose(home) }
})

test("ACC-27 busy seat: urgent skips quiet, normal waits out the 15 s quiet cap, stop mid-attempt records a retry", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a } = await twinServer("busy")
  try {
    await raw(socket, "respawn-pane", "-k", "-t", a, "sh -c 'while :; do date +%N; sleep 0.1; done'")
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, tmux: { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 } }))
    const { server, session, pane } = await tmux.identity.evidence(a)
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${randomUUID()}','${ALICE.teammateId}','tmux',
      '${canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane })}',1,'2026-11-11T00:00:00.000Z')`)
    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const peer = connect(home)
    const post = async(priority: string): Promise<string> => {
      peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: BOB, targets: [ALICE], body: priority, priority } })
      return ((await peer.next()) as { result: { data: { message: { messageId: string } } } }).result.data.message.messageId
    }
    const fact = (id: string) => ({ ...db.prepare(`select r.notified_at as notified, d.token, d.attempts, d.retry_ms as retry from receipts r
      left join deliveries d on d.message_id=r.message_id and d.recipient_id=r.recipient_id where r.message_id=?`).get(id) }) as { notified: string | null; token: string | null; attempts: number | null; retry: number | null }
    const until = async(check: () => boolean, ms: number): Promise<number> => {
      const start = Date.now()
      while (!check() && Date.now() - start < ms) await sleep(100)
      assert.ok(check())
      return Date.now() - start
    }
    const urgent = await post("urgent")
    assert.ok(await until(() => fact(urgent).notified !== null, 5000) < 5000, "urgent pastes into a busy seat without the quiet gate")
    const normal = await post("normal")
    assert.ok(await until(() => fact(normal).notified !== null, 25_000) >= 15_000, "1 s batch window + the 15 s quiet cap")
    const late = await post("normal")
    await until(() => fact(late).token !== null, 5000)
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    assert.deepEqual([fact(late).notified, fact(late).token, fact(late).attempts, fact(late).retry !== null], [null, null, 1, true], "drain aborts the attempt and records its retry")
    peer.end()
    db.close()
  } finally { await dispose(home) }
}, 60_000)

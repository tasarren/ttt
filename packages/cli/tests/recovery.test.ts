import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { promises as fsp } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Writable } from "node:stream"
import { test, vi } from "vitest"

import { canonicalJson } from "@ttt/board"
import { setTimeout as sleep } from "node:timers/promises"
import { retrySaved } from "../src/client/invoke.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { RecoveryStore } from "../src/client/recovery.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import { ALICE, BOB, connect, dispose, seededHome, send, status, ttt } from "./fixtures/daemon.ts"

type Show = { local: { kind: string; reason?: string }; server: { kind: string; current?: string } }

test("saved envelopes survive lost output, list/show never dispatch, and retry replays the exact result once", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const recovery = await RecoveryStore.open(home)
    const old = await recovery.publish(send({ incarnation: randomUUID(), configRevision: "a".repeat(64) }, "old"))
    const invalid = await recovery.publish(send({ incarnation, configRevision: "a".repeat(64) }, "broken"))
    const invalidPath = join(home, "recovery", incarnation, `${invalid.request.requestId}.json`)
    await writeFile(invalidPath, `${invalid.text} `)
    const listed = await ttt(home, "recover", "list")
    assert.equal((JSON.parse(listed.stdout) as { items: unknown[] }).items.length, 2)
    const offline = JSON.parse((await ttt(home, "recover", "show", old.request.requestId)).stdout) as Show
    assert.deepEqual([offline.local.kind, offline.server.kind], ["pending", "unavailable"])
    assert.equal((await ttt(home, "recover", "retry", randomUUID())).code, 2)
    await assert.rejects(lstat(join(home, "run", "ttt.sock")), "list/show/unknown retry start no daemon")

    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const request = send(store, "\uFEFFsaved body")
    const lost = await DaemonConnection.open(home)
    const closed = new RecoveryOutput(new Writable({ write(_chunk, _encoding, done) { done(new Error("stdout closed")) } }))
    await assert.rejects(retrySaved({ store: recovery, connection: lost, output: closed, saved: await recovery.publish(request) }), /not delivered; recovery record retained/)
    closed.close()
    lost.close()
    const path = join(home, "recovery", incarnation, `${request.requestId}.json`)
    assert.equal(await readFile(path, "utf8"), canonicalJson(request), "lost output keeps the exact canonical envelope")
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(join(home, "recovery"))).mode & 0o777, 0o700)
    await assert.rejects(recovery.publish({ ...request, input: { ...request.input, body: "other" } }))
    assert.equal(await readFile(path, "utf8"), canonicalJson(request), "a second publication never replaces the first")

    const facts = (): string => {
      const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
      try { return JSON.stringify([db.prepare("select * from receipts").all(), db.prepare("select request_id, result from operation_results").all(), db.prepare("select write_count from store_meta").get()]) } finally { db.close() }
    }
    const before = facts()
    const shown = JSON.parse((await ttt(home, "recover", "show", request.requestId)).stdout) as Show
    assert.deepEqual([shown.local.kind, shown.server.kind], ["pending", "retained"])
    const mismatch = JSON.parse((await ttt(home, "recover", "show", old.request.requestId)).stdout) as Show
    assert.deepEqual([mismatch.server.kind, mismatch.server.current], ["incarnation-mismatch", incarnation])
    const corrupt = JSON.parse((await ttt(home, "recover", "show", invalid.request.requestId)).stdout) as Show
    assert.deepEqual([corrupt.local.kind, corrupt.server.kind], ["invalid", "not-queried"])
    assert.equal(facts(), before, "show changes nothing")

    const refused = await ttt(home, "recover", "retry", old.request.requestId)
    assert.notEqual(refused.code, 0, "an old-incarnation envelope never executes")
    const retried = await ttt(home, "recover", "retry", request.requestId)
    assert.equal(retried.code, 0, retried.stderr)
    const line = JSON.parse(retried.stdout) as { outcome: string; result: { data: { message: { body: { text: string } } } } }
    assert.equal(line.outcome, "replay")
    assert.equal(line.result.data.message.body.text, "\uFEFFsaved body")
    assert.equal(facts(), before, "replay adds no effects")
    const left = (await recovery.list()).items.map((item) => `${item.condition}:${item.requestId ?? ""}`).sort()
    assert.deepEqual(left, ["invalid:", `pending:${old.request.requestId}`, "staging:"], "retry removes only its envelope; invalid and staging records stay")
    assert.equal(await readFile(invalidPath, "utf8"), `${invalid.text} `, "invalid records stay diagnosable")
  } finally { await dispose(home) }
})

test("ACC-24 waits: one live claimant, disconnect release, mutual-wait refusal, one parked watch per connection", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const opening = (timeoutSeconds: number | null) => ({ ...send(store, ""), op: "wait", input: { actor: BOB, waitId: randomUUID(), timeoutSeconds, policy: { seconds: 120, maxSeconds: 300, maxIdle: 5 } } })
    const raw = (socket: ReturnType<typeof connect>, op: string, input: object) => { socket.send({ ...send(store, ""), op, input, callId: randomUUID() }); return socket.next() }

    const owner = connect(home)
    const held = opening(null)
    assert.equal((await raw(owner, "wait", held.input) as { outcome: string }).outcome, "committed")
    owner.send({ v: 1, callId: randomUUID(), op: "watch", timeoutMs: 60_000 })
    const rivals = Array.from({ length: 5 }, () => connect(home))
    const refused = await Promise.all(rivals.map(async(r) => raw(r, "wait-claim", { actor: BOB, waitId: held.input.waitId })))
    assert.deepEqual(refused.map((f) => f["code"]), Array(5).fill("CLAIM_CONFLICT"), "six sockets, one claimant")
    owner.end()
    await sleep(100)
    const taken = await raw(rivals[0]!, "wait-claim", { actor: BOB, waitId: held.input.waitId }) as { result: { data: { generation: number } } }
    assert.equal(taken.result.data.generation, 1, "disconnect during a parked watch releases the claim")
    // Crossing send-with-wait on two sockets: one admitted, the other refused with no message; any-mail waits never refuse.
    const asking = (actor: typeof BOB, target: typeof BOB) => ({ ...send(store, "").input, actor, targets: [target], body: "x", wait: { waitId: randomUUID(), seconds: 60 } })
    const messages = () => { const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true }); try { return (db.prepare("select count(*) as n from messages").get() as { n: number }).n } finally { db.close() } }
    assert.equal((await raw(rivals[1]!, "send", asking(ALICE, BOB)))["outcome"], "committed")
    const before = messages()
    assert.equal((await raw(rivals[2]!, "send", asking(BOB, ALICE)))["code"], "MUTUAL_WAIT")
    assert.equal(messages(), before, "the refused send commits nothing")
    assert.equal((await raw(rivals[2]!, "send", asking(ALICE, BOB)))["outcome"], "committed", "Bob's any-mail wait does not refuse")
    assert.equal((await raw(rivals[2]!, "read", { actor: BOB, max: 10, latest: false, only: null, audit: null }) as { result: { data: { items: unknown[] } } }).result.data.items.length, 2)
    for (const r of rivals) r.end()
    const twice = await DaemonConnection.open(home)
    const parked = twice.call({ type: "watch", timeoutMs: 200 })
    assert.equal((await twice.call({ type: "watch", timeoutMs: 200 }) as { code?: string }).code, "INVALID_REQUEST", "a second parked watch is a settled error, not a broken connection")
    assert.equal((await parked).kind, "wake")
    twice.close()
    assert.equal(status(await ttt(home, "daemon", "status")).state, "ready", "the dropped watch left no stuck job")

  } finally { await dispose(home) }
})

test("a failed envelope publication dispatches nothing and keeps its staging evidence", async(t) => {
  const home = await mkdtemp(join(tmpdir(), "ttt-recovery-fault-"))
  const linkMock = vi.spyOn(fsp, "link").mockImplementation(async() => { throw Object.assign(new Error("injected link"), { code: "EIO" }) })
  syncBuiltinESMExports()
  t.onTestFinished(async() => { linkMock.mockRestore(); syncBuiltinESMExports(); await rm(home, { recursive: true, force: true }) })
  const store = await RecoveryStore.open(home)
  const incarnation = randomUUID()
  const request = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation, configRevision: "a".repeat(64),
    caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets: [BOB], body: "fault", subject: null,
      priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
  // context.ts execute publishes before it dispatches, so a failed publication never reaches the daemon.
  await assert.rejects(store.publish(request), /injected link/)
  const folder = join(home, "recovery", incarnation)
  const names = await readdir(folder)
  assert.equal(names.filter((name) => name.endsWith(".json")).length, 0, "no published claim")
  assert.ok(names.some((name) => name.includes(".tmp.")), "staging evidence remains")
})

test("list pages bounded output and never exceeds its 1 MiB encoded cap", async() => {
  const home = await mkdtemp(join(tmpdir(), "ttt-recovery-list-"))
  const incarnation = randomUUID()
  await mkdir(join(home, "recovery"), { mode: 0o700 })
  const folder = join(home, "recovery", incarnation)
  await mkdir(folder, { mode: 0o700 })
  const targets = Array.from({ length: 16 }, () => ({ sessionId: randomUUID(), teammateId: randomUUID() }))
  const text = (index: number): string => canonicalJson({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(),
    incarnation, configRevision: "a".repeat(64), caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets,
      body: `queued ${index}`, subject: null, priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } })
  for (let offset = 0; offset < 1200; offset += 200) {
    await Promise.all(Array.from({ length: 200 }, (_, index) => {
      const payload = text(offset + index)
      const parsed = JSON.parse(payload) as { requestId: string }
      return writeFile(join(folder, `${parsed.requestId}.json`), payload, { mode: 0o600 })
    }))
  }
  try {
    const store = await RecoveryStore.open(home)
    const first = await store.list({ max: 1000 })
    assert.ok(first.items.length > 0 && first.items.length <= 1000)
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 1024 * 1024, "one page stays within the encoded cap")
    assert.ok(first.next !== null)
    const seen = new Set(first.items.map((item) => item.requestId))
    let page = first
    for (let count = 0; page.next !== null; count++) {
      assert.ok(count < 3)
      page = await store.list({ max: 1000, after: page.next })
      const repeated = page.items.filter((item) => item.requestId !== null && seen.has(item.requestId))
      assert.deepEqual(repeated.map((item) => item.requestId), [], `page ${count} repeats ${String(page.next)}`)
      for (const item of page.items) if (item.requestId !== null) seen.add(item.requestId)
    }
    assert.equal(seen.size, 1200)
  } finally { await rm(home, { recursive: true, force: true }) }
})

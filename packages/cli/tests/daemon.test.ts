import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "vitest"

import { canonicalHome, socketPath } from "../src/daemon/ownership.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import { daemonSettings } from "../src/settings.ts"
import { connect, dispose, pids, released, seededHome, send, status, tempHome, ttt, tttEnv, ALICE, BOB } from "./fixtures/daemon.ts"

test("one owner among competing starters; stale sockets, paused owners and old instances never displace it", async() => {
  const home = await tempHome()
  const alias = `${home}-alias`
  try {
    await canonicalHome(home, true)
    await writeFile(socketPath(home), "not-a-socket")
    assert.notEqual((await ttt(home, "daemon", "start")).code, 0)
    assert.equal(await readFile(socketPath(home), "utf8"), "not-a-socket", "non-socket data stays intact")
    await rm(socketPath(home))
    const orphan = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(socketPath(home))})`])
    for (let tries = 0; !(await lstat(socketPath(home)).then((s) => s.isSocket(), () => false)); tries++) { assert.ok(tries < 200); await sleep(10) }
    orphan.kill("SIGKILL")
    await new Promise((resolve) => { orphan.once("close", resolve) })

    await symlink(home, alias)
    const starters = await Promise.all([home, alias, ...Array.from({ length: 10 }, () => home)].map((spelling) => ttt(spelling, "daemon", "start")))
    const ids = new Set(starters.map((run) => status(run).instanceId))
    assert.equal(ids.size, 1, "twelve starters admit one instance over a stale socket")
    const [first] = [...ids]
    assert.equal(status(starters[0]!).state, "ready")

    const [owner] = await pids(`ttt-candidate ${home}`)
    assert.ok(owner)
    process.kill(owner, "SIGSTOP")
    try { assert.notEqual((await ttt(home, "daemon", "start")).code, 0, "a paused owner is not displaced") } finally { process.kill(owner, "SIGCONT") }
    assert.equal(status(await ttt(home, "daemon", "status")).instanceId, first)

    const stopped = await ttt(home, "daemon", "stop")
    assert.equal((JSON.parse(stopped.stdout) as { instanceId: string }).instanceId, first)
    await released(home)
    const second = status(await ttt(home, "daemon", "start")).instanceId
    assert.notEqual(second, first)
    const stale = connect(home)
    stale.send({ v: 1, callId: randomUUID(), op: "stop", instanceId: first })
    assert.equal((await stale.next())["code"], "STALE_INSTANCE")
    stale.end()
    const still = status(await ttt(home, "daemon", "status"))
    assert.deepEqual([still.instanceId, still.state], [second, "ready"], "an old-instance stop cannot stop its replacement")
  } finally {
    await rm(alias, { force: true })
    await dispose(home)
  }
})

test("a writer or reader worker kill ends the owner and a restart admits a new instance", async() => {
  for (const role of ["writer", "reader"]) {
    const { home, incarnation } = await seededHome()
    const env = { NODE_OPTIONS: `--import ${new URL("./fixtures/kill-worker.mjs", import.meta.url).href}`, TTT_KILL_ROLE: role, TTT_PATCH_WORKER: "1" }
    try {
      const first = status(await tttEnv(home, env, "daemon", "start"))
      const store = { incarnation, configRevision: first.configRevision }
      const c = connect(home)
      c.send({ callId: randomUUID(), ...send(store, "alive") })
      const frame = await c.next()
      assert.equal(frame["outcome"], "committed", JSON.stringify(frame).slice(0, 400))
      c.end()
      const targets = await pids(`ttt-candidate ${home}`)
      assert.ok(targets.length > 0, "the candidate owns the worker")
      for (const pid of targets) process.kill(pid, "SIGUSR2")
      await released(home)
      const second = status(await tttEnv(home, env, "daemon", "start"))
      assert.notEqual(second.instanceId, first.instanceId, `${role} kill ends that owner`)
    } finally { await dispose(home).catch(() => undefined) }
  }
})

test("a candidate that fails before prepared or never reports it leaves no owner", async() => {
  const preload = new URL("./fixtures/drop-prepared.mjs", import.meta.url).href
  for (const flag of ["TTT_TEST_FAIL_CANDIDATE", "TTT_TEST_DROP_PREPARED"]) {
    const home = await tempHome()
    try {
      const run = await tttEnv(home, { NODE_OPTIONS: `--import ${preload}`, [flag]: "1" }, "daemon", "start")
      assert.notEqual(run.code, 0, `${flag} fails startup`)
      await released(home)
      for (let deadline = Date.now() + 5000; (await pids(home)).length > 0 && Date.now() < deadline;) await sleep(50)
      assert.deepEqual(await pids(home), [], "the guardian reaped the candidate")
    } finally { await rm(home, { recursive: true, force: true }) }
  }
})

test("application frames replay exactly, refuse old incarnations and stale config, and bound per-socket work", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const ready = status(await ttt(home, "daemon", "start"))
    assert.equal(ready.application.incarnation, incarnation)
    const store = { incarnation, configRevision: ready.configRevision }
    const c = connect(home)
    const call = (frame: object): Promise<Record<string, unknown>> => { c.send({ callId: randomUUID(), ...frame }); return c.next() }
    const request = send(store, "hello")
    const committed = await call(request)
    assert.equal(committed["outcome"], "committed")
    const replay = await call(request)
    assert.equal(replay["outcome"], "replay")
    assert.deepEqual(replay["result"], committed["result"])
    assert.equal((await call({ ...request, input: { ...request.input, body: "changed" } }))["code"], "REQUEST_KEY_CONFLICT")
    assert.equal((await call({ ...send(store, "old"), incarnation: randomUUID() }))["code"], "STORE_INCARNATION_MISMATCH")

    const held = new DatabaseSync(join(home, "ttt.sqlite"))
    held.exec("BEGIN IMMEDIATE")
    for (let index = 0; index < 8; index++) c.send({ callId: randomUUID(), ...send(store, `queued ${index}`) })
    await sleep(400)
    assert.equal((await call({ v: 1, op: "status" }))["kind"], "status", "control answers on a socket behind a paused writer")
    const fresh = connect(home)
    fresh.send({ v: 1, callId: randomUUID(), op: "status" })
    assert.equal((await fresh.next())["state"], "ready")
    fresh.end()
    const ninth = send(store, "ninth")
    const busy = await call(ninth)
    assert.deepEqual([busy["code"], busy["requestId"]], ["BUSY", ninth.requestId])
    held.exec("COMMIT")
    held.close()
    for (let index = 0; index < 8; index++) assert.equal((await c.next())["outcome"], "committed")

    await writeFile(join(home, "config.jsonc"), "{ \"notifySeconds\": 45 }\n")
    const changed = (await daemonSettings({ ...process.env, TTT_HOME: home })).configRevision
    assert.notEqual(changed, store.configRevision)
    assert.equal((await call({ ...send(store, "new"), configRevision: changed }))["code"], "CONFIG_REVISION_MISMATCH")
    assert.deepEqual((await call(request))["result"], committed["result"], "the original still replays after a config change")
    c.end()

    const bad = connect(home)
    bad.send(Buffer.from([0xc3, 0x28, 10]))
    assert.equal((await bad.next())["code"], "INVALID_UTF8")
    for (let tries = 0; !bad.closed(); tries++) { assert.ok(tries < 300); await sleep(10) }
    assert.equal(status(await ttt(home, "daemon", "status")).state, "ready")
  } finally { await dispose(home) }
})

test("body and frame limits refuse one byte past, and a slow reader leaves control answerable", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const ready = status(await ttt(home, "daemon", "start"))
    const store = { incarnation, configRevision: ready.configRevision }
    const c = connect(home)
    const call = (frame: object): Promise<Record<string, unknown>> => { c.send({ callId: randomUUID(), ...frame }); return c.next() }
    assert.equal((await call(send(store, "x".repeat(1_048_576))))["outcome"], "committed")
    assert.equal((await call(send(store, "x".repeat(1_048_577))))["code"], "BODY_TOO_LARGE")
    const oversized = send(store, "y")
    const frame = await call({ ...oversized, input: { ...oversized.input, subject: "s".repeat(7_000_000) } })
    assert.equal(frame["code"], "FRAME_TOO_LARGE", JSON.stringify(frame).slice(0, 400))
    const read = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation, configRevision: store.configRevision,
      caller: { mode: "explicit" }, op: "read", input: { actor: BOB, max: 1000, latest: false, only: null, audit: null } }
    c.send({ callId: randomUUID(), ...read })
    await sleep(300)
    const fresh = connect(home)
    fresh.send({ v: 1, callId: randomUUID(), op: "status" })
    assert.equal((await fresh.next())["state"], "ready", "control answers while the slow socket holds a result")
    fresh.end()
    c.end()
  } finally { await dispose(home) }
})

test("a writer killed while committing leaves no partial message or receipt", async() => {
  const fixture = new URL("./fixtures/commit-storm.mjs", import.meta.url).href
  for (let attempt = 0; attempt < 6; attempt++) {
    const { home } = await seededHome()
    const child = spawn(process.execPath, [fixture, home], { stdio: "ignore" })
    const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve() }) })
    try {
      await sleep(4 + attempt * 4)
      child.kill("SIGKILL")
      await exited
      const db = new DatabaseSync(join(home, "ttt.sqlite"))
      const count = (query: string): number => (db.prepare(query).get() as { n: number }).n
      try {
        assert.equal(count("select count(*) as n from messages"), count("select count(*) as n from threads"))
        assert.equal(count("select count(*) as n from messages"), count("select count(*) as n from operation_results"))
        assert.equal(count(`select count(*) as n from messages m where
          (select count(*) from message_recipients a where a.message_id = m.id) <>
          (select count(*) from receipts r where r.message_id = m.id)`), 0, `attempt ${attempt}`)
      } finally { db.close() }
    } finally { await rm(home, { recursive: true, force: true }) }
  }
})
function insertOversized(home: string, tail: string): void {
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  try {
    const at = "2026-11-11T12:00:00.000Z"
    const id = `ttt-20261111-120000-${tail}`
    const body = "z".repeat(9 * 1024 * 1024)
    db.prepare("insert into threads (id,creator_session_id,subject,created_at) values (?,?,?,?)").run(id, ALICE.sessionId, "big", at)
    db.prepare(`insert into messages (id,thread_id,sender_id,created_at,kind,priority,reply_expected,in_reply_to,subject,replace_key,expires_at,body,body_bytes,body_sha256,source_meta)
      values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, id, ALICE.teammateId, at, "message", "normal", 0, null, "big", null, null,
      body, Buffer.byteLength(body), createHash("sha256").update(body).digest("hex"), null)
    db.prepare("insert into message_recipients (message_id,position,teammate_id) values (?,?,?)").run(id, 0, BOB.teammateId)
    db.prepare("insert into receipts (message_id,recipient_id,state,mailbox_seq,enqueued_at) values (?,?,?,?,?)").run(id, BOB.teammateId, "unread", 1, at)
  } finally { db.close() }
}

test("a corrupted stream chunk is refused before any result is reported", async() => {
  const { home, incarnation } = await seededHome()
  const proxy = await tempHome()
  await mkdir(join(proxy, "run"), { recursive: true, mode: 0o700 })
  insertOversized(home, "abcdefab")
  insertOversized(home, "abcdefac")
  const ready = status(await ttt(home, "daemon", "start"))
  const request = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation, configRevision: ready.configRevision,
    caller: { mode: "explicit" }, op: "read", input: { actor: BOB, max: 1000, latest: false, only: null, audit: null } }
  const real = await DaemonConnection.open(home)
  const stream = async(): Promise<{ outcome: string; body: string }> => {
    const chunks: Buffer[] = []
    const outcome = await real.call({ type: "execute", request } as never, (_id, bytes) => { chunks.push(bytes) })
    return { outcome: outcome.kind === "result" ? outcome.outcome : outcome.kind, body: Buffer.concat(chunks).toString("utf8") }
  }
  const first = await stream()
  const replay = await stream()
  real.close()
  assert.equal(first.outcome, "committed")
  assert.equal(replay.outcome, "replay", "the retained oversized result streams again")
  assert.equal(replay.body, first.body)
  assert.equal(Buffer.byteLength(first.body), 9 * 1024 * 1024)
  const upstream = socketPath(home)
  const server = createServer((client) => {
    const real = createConnection(upstream)
    let pending = ""
    client.on("data", (chunk: Buffer) => real.write(chunk))
    real.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8")
      let at = pending.indexOf("\n")
      while (at >= 0) {
        const line = pending.slice(0, at)
        pending = pending.slice(at + 1)
        try {
          const frame = JSON.parse(line) as { kind?: string; data?: string }
          if (frame.kind === "result-chunk" && typeof frame.data === "string") {
            const bytes = Buffer.from(frame.data, "base64")
            bytes[0] = (bytes[0] ?? 0) ^ 0xff
            frame.data = bytes.toString("base64")
            client.write(`${JSON.stringify(frame)}\n`)
          } else client.write(`${line}\n`)
        } catch { client.write(`${line}\n`) }
        at = pending.indexOf("\n")
      }
    })
    real.on("close", () => client.destroy())
    client.on("close", () => real.destroy())
  })
  await new Promise<void>((resolve) => server.listen(join(proxy, "run", "ttt.sock") as never, resolve))
  try {
    const connection = await DaemonConnection.open(proxy)
    await assert.rejects(connection.call({ type: "execute", request: { ...request, requestId: randomUUID() } } as never, () => undefined), /body digest|invalid daemon frame/)
    connection.close()
  } finally {
    server.close()
    await rm(proxy, { recursive: true, force: true })
    await dispose(home)
  }
})

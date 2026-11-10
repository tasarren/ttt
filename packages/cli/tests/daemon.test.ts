import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "vitest"

import { canonicalHome, socketPath } from "../src/daemon/ownership.ts"
import { daemonSettings } from "../src/settings.ts"
import { connect, dispose, pids, released, seededHome, send, status, tempHome, ttt } from "./fixtures/daemon.ts"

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

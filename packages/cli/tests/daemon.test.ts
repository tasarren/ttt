import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "vitest"

import { ModuleRegistry } from "@ttt/core"
import type { ConfigSectionParser } from "@ttt/core"
import { DaemonConfig, HomeOwnership, ROOT_KEYS, SECTION_KEYS, callerEnv, defaultRuntimeSettings, loadClientSettings, socketPath } from "@ttt/daemon"
import { RecoveryStore, connectDaemon } from "@ttt/daemon-client"
import { ENTRY_KEYS, parseHarnessesJson } from "@ttt/harnesses"
import { parseTmuxConfig } from "@ttt/tmux"
import { createBaseContext, openApi } from "../src/cli-context.ts"
import { connect, dispose, pids, released, seededHome, send, status, tempHome, ttt, tttEnv, ALICE, BOB } from "./fixtures/daemon.ts"

test("one owner among competing starters; stale sockets, paused owners and old instances never displace it", async() => {
  const home = await tempHome()
  const alias = `${home}-alias`
  try {
    await HomeOwnership.canonical(home, true)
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

    await writeFile(join(home, "config.jsonc"), "{ \"readMax\": 45 }\n")
    const changed = (await DaemonConfig.load(home)).configRevision
    assert.notEqual(changed, store.configRevision)
    assert.equal((await call({ ...send(store, "new"), configRevision: changed }))["code"], "CONFIG_REVISION_MISMATCH")
    assert.deepEqual((await call(request))["result"], committed["result"], "the original still replays after a config change")
    c.end()

    // Body and frame limits refuse one byte past; a slow reader holding a big result leaves control answerable.
    const big = connect(home)
    const bigCall = (frame: object): Promise<Record<string, unknown>> => { big.send({ callId: randomUUID(), ...frame }); return big.next() }
    assert.equal((await bigCall(send(store, "x".repeat(1_048_576))))["outcome"], "committed")
    assert.equal((await bigCall(send(store, "x".repeat(1_048_577))))["code"], "BODY_TOO_LARGE")
    big.send({ callId: randomUUID(), ...send(store, ""), op: "read", input: { actor: BOB, max: 1000, latest: false, only: null, audit: null } })
    await sleep(300)
    const control = connect(home)
    control.send({ v: 1, callId: randomUUID(), op: "status" })
    assert.equal((await control.next())["state"], "ready", "control answers while the slow socket holds a result")
    control.end()
    big.end()
    const oversized = send(store, "y")
    const frame = await once(home, { ...oversized, input: { ...oversized.input, subject: "s".repeat(7_000_000) } })
    assert.equal(frame["code"], "FRAME_TOO_LARGE", JSON.stringify(frame).slice(0, 400))

    const bad = connect(home)
    bad.send(Buffer.from([0xc3, 0x28, 10]))
    assert.equal((await bad.next())["code"], "INVALID_UTF8")
    for (let tries = 0; !bad.closed(); tries++) { assert.ok(tries < 300); await sleep(10) }
    assert.equal(status(await ttt(home, "daemon", "status")).state, "ready")
  } finally { await dispose(home) }
})

/** One frame on its own socket; the socket closes after the answer. */
async function once(home: string, frame: object): Promise<Record<string, unknown>> {
  const socket = connect(home)
  socket.send({ callId: randomUUID(), ...frame })
  try { return await socket.next() } finally { socket.end() }
}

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
        const messages = count("select count(*) as n from messages")
        assert.deepEqual([count("select count(*) as n from threads"), count("select count(*) as n from operation_results"), count(`select count(*) as n from messages m
          where (select count(*) from message_recipients a where a.message_id = m.id) <> (select count(*) from receipts r where r.message_id = m.id)`)], [messages, messages, 0], `attempt ${attempt}`)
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
  const real = await connectDaemon({ kind: "unix", socketPath: socketPath(home) })
  const stream = async(): Promise<{ outcome: string; body: string }> => {
    const chunks: Buffer[] = []
    const reply = await real.execute(request as never, (_id, bytes) => { chunks.push(bytes) })
    return { outcome: reply.outcome, body: Buffer.concat(chunks).toString("utf8") }
  }
  const first = await stream()
  const replay = await stream()
  await real.close()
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
        const frame = JSON.parse(line) as { kind?: string; data?: string }
        if (frame.kind === "result-chunk" && typeof frame.data === "string") {
          const bytes = Buffer.from(frame.data, "base64")
          bytes[0] = (bytes[0] ?? 0) ^ 0xff
          frame.data = bytes.toString("base64")
        }
        client.write(`${JSON.stringify(frame)}\n`)
        at = pending.indexOf("\n")
      }
    })
    real.on("close", () => client.destroy())
    client.on("close", () => real.destroy())
  })
  await new Promise<void>((resolve) => server.listen(join(proxy, "run", "ttt.sock") as never, resolve))
  try {
    const connection = await connectDaemon({ kind: "unix", socketPath: socketPath(proxy) })
    await assert.rejects(connection.execute({ ...request, requestId: randomUUID() } as never, () => undefined), /body digest|invalid daemon|incomplete daemon/)
    await connection.close()
  } finally {
    server.close()
    await rm(proxy, { recursive: true, force: true })
    await dispose(home)
  }
})

test("ACC-71: daemon owns runtime config, invalid restart preserves owner, valid restart replays committed and fences uncommitted", async() => {
  const { home, incarnation } = await seededHome()
  try {
    await writeFile(join(home, "settings.jsonc"), "{ \"readMax\": 99 }\n")
    const stoppedShow = JSON.parse((await ttt(home, "config", "show")).stdout) as { source: string; readMax: number }
    assert.deepEqual([stoppedShow.source, stoppedShow.readMax], ["disk", 10], "stopped show reads disk and ignores legacy settings.jsonc")
    assert.equal((await ttt(home, "config", "validate")).code, 0)
    assert.equal(status(await ttt(home, "daemon", "status")).state, "stopped", "show and validate leave daemon stopped")

    const initial = status(await ttt(home, "daemon", "start"))
    const activeShow = JSON.parse((await ttt(home, "config", "show")).stdout) as { source: string; readMax: number; configRevision: string }
    assert.deepEqual([activeShow.source, activeShow.readMax, activeShow.configRevision], ["active", 10, initial.configRevision])
    const cliBin = new URL("../src/ttt.ts", import.meta.url).pathname
    const staleClient = await loadClientSettings(callerEnv({ ...process.env, TTT_HOME: home }), cliBin)

    const recovery = await RecoveryStore.open(home)
    const committedReq = send({ incarnation, configRevision: initial.configRevision }, "committed-before-restart")
    const pendingReq = send({ incarnation, configRevision: initial.configRevision }, "pending-before-restart")
    await recovery.publish(committedReq)
    await recovery.publish(pendingReq)
    const c = connect(home)
    c.send({ callId: randomUUID(), ...committedReq })
    const committedFrame = await c.next()
    assert.equal(committedFrame["outcome"], "committed")
    c.end()

    await writeFile(join(home, "config.jsonc"), "{ \"readMax\": 45 }\n")
    const duringValidEdit = JSON.parse((await ttt(home, "config", "show")).stdout) as { source: string; readMax: number; configRevision: string }
    assert.deepEqual([duringValidEdit.source, duringValidEdit.readMax, duringValidEdit.configRevision], ["active", 10, initial.configRevision], "valid disk edit does not alter active settings")
    assert.equal((await ttt(home, "teammate", "list", "--all")).code, 0, "ordinary CLI commands keep working after valid edit")

    await writeFile(join(home, "config.jsonc"), "{ broken\n")
    const duringCorrupt = JSON.parse((await ttt(home, "config", "show")).stdout) as { source: string; readMax: number }
    assert.deepEqual([duringCorrupt.source, duringCorrupt.readMax], ["active", 10], "active settings ignore malformed disk edits")
    assert.equal((await ttt(home, "teammate", "list", "--all")).code, 0, "ordinary CLI commands never read malformed disk config")
    const badValidate = await ttt(home, "config", "validate")
    assert.equal(badValidate.code, 2)
    assert.match(badValidate.stderr, /config\.jsonc:/)
    const badRestart = await ttt(home, "daemon", "restart")
    assert.equal(badRestart.code, 2)
    assert.match(badRestart.stderr, /config\.jsonc:/)
    const stillRunning = status(await ttt(home, "daemon", "status"))
    assert.deepEqual([stillRunning.instanceId, stillRunning.configRevision], [initial.instanceId, initial.configRevision], "invalid restart preserves running daemon")

    const huge = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`h${i}`, { bin: "sh", ready: "x".repeat(600), ...(i === 0 ? { default: true } : {}) }]))
    await writeFile(join(home, "config.jsonc"), JSON.stringify({ harnesses: huge }))
    const overRestart = await ttt(home, "daemon", "restart")
    assert.equal(overRestart.code, 2, "oversized config refused at preflight before stopping")
    assert.match(overRestart.stderr, /daemon control limit/)
    assert.equal(status(await ttt(home, "daemon", "status")).instanceId, initial.instanceId)

    await writeFile(join(home, "config.jsonc"), "{ \"readMax\": 45, \"harnesses\": { \"constructor\": { \"bin\": \"sh\", \"ready\": \"x\", \"default\": true } } }\n")
    const restarted = status(await ttt(home, "daemon", "restart"))
    assert.notEqual(restarted.instanceId, initial.instanceId)
    assert.notEqual(restarted.configRevision, initial.configRevision)
    const afterShow = JSON.parse((await ttt(home, "config", "show")).stdout) as { source: string; readMax: number; harnesses: { declared: Record<string, unknown> }; configRevision: string }
    assert.deepEqual([afterShow.source, afterShow.readMax, Object.keys(afterShow.harnesses.declared), afterShow.configRevision],
      ["active", 45, ["constructor"], restarted.configRevision])

    // Mid-command owner change: same-socket status verifies the active owner, and stale snapshots refuse before API/records calls.
    const direct = await connectDaemon({ kind: "unix", socketPath: socketPath(home) })
    try {
      const live = await direct.status()
      assert.deepEqual([live.instanceId, live.configRevision], [restarted.instanceId, restarted.configRevision])
    } finally { await direct.close() }
    const priorHome = process.env["TTT_HOME"]
    process.env["TTT_HOME"] = home
    try {
      await assert.rejects(openApi(createBaseContext(staleClient, new ModuleRegistry(), cliBin)), /daemon restarted with new settings during command/)
    } finally {
      if (priorHome === undefined) delete process.env["TTT_HOME"]
      else process.env["TTT_HOME"] = priorHome
    }

    const replayed = await ttt(home, "recover", "retry", committedReq.requestId)
    assert.equal(replayed.code, 0, replayed.stderr)
    const replayedFrame = JSON.parse(replayed.stdout) as { outcome: string; result: unknown }
    assert.deepEqual([replayedFrame.outcome, replayedFrame.result], ["replay", committedFrame["result"]], "committed replay returns the exact retained result")
    const fenced = await ttt(home, "recover", "retry", pendingReq.requestId)
    assert.notEqual(fenced.code, 0, "incompatible uncommitted request stays fenced after restart")
    assert.match(fenced.stdout + fenced.stderr, /CONFIG_REVISION_MISMATCH/)
    assert.equal((await recovery.read(incarnation, pendingReq.requestId)).request.requestId, pendingReq.requestId, "fenced uncommitted envelope stays pending")
  } finally { await dispose(home) }
})

test("config.schema.json names every setting the parser knows, with its defaults; a $schema line parses", async() => {
  type Node = { properties: Record<string, { default?: unknown; deprecated?: boolean; properties?: Record<string, { default?: unknown }>; additionalProperties?: Node }> }
  const schema = JSON.parse(await readFile(new URL("../../../config.schema.json", import.meta.url), "utf8")) as Node
  const sections = SECTION_KEYS as Record<string, string[]>
  assert.deepEqual(Object.keys(schema.properties).sort(), [...ROOT_KEYS].sort())
  for (const [name, keys] of Object.entries(sections)) assert.deepEqual(Object.keys(schema.properties[name]!.properties!).sort(), [...keys].sort(), name)
  assert.deepEqual(Object.keys(schema.properties["harnesses"]!.additionalProperties!.properties).sort(), [...ENTRY_KEYS].sort())
  const defaults = defaultRuntimeSettings() as unknown as Record<string, unknown>
  for (const [key, node] of Object.entries(schema.properties)) {
    if (key in sections && key !== "remote") for (const [inner, leaf] of Object.entries(node.properties!)) assert.equal(leaf.default, (defaults[key] as Record<string, unknown>)[inner], `${key}.${inner}`)
    else if (key !== "harnesses" && key !== "$schema" && key !== "remote") assert.equal(node.default, node.deprecated === true ? undefined : defaults[key], key)
  }
  const home = await tempHome()
  try {
    const parsers = new Map<string, ConfigSectionParser>([
      ["tmux", parseTmuxConfig],
      ["harnesses", parseHarnessesJson],
    ])
    await writeFile(join(home, "config.jsonc"), JSON.stringify({ $schema: "https://example.invalid/config.schema.json", notifySeconds: 3, readMax: 7 }))
    const loaded = await DaemonConfig.load(home, parsers)
    assert.deepEqual([loaded.settings.readMax, loaded.deprecated], [7, ["notifySeconds"]])
    assert.equal(loaded.settings.harnesses.source, "shipped")
    assert.deepEqual(Object.keys(loaded.settings.harnesses.declared).sort(), ["claude", "codex", "opencode", "opencode2"])

    await writeFile(join(home, "config.jsonc"), JSON.stringify({ harnesses: { opencode2: { default: true } } }))
    const presetLoaded = await DaemonConfig.load(home, parsers)
    assert.equal(presetLoaded.settings.harnesses.defaultName, "opencode2")
    const oc2 = presetLoaded.settings.harnesses.declared["opencode2"]
    assert.ok(oc2 !== undefined)
    assert.equal(oc2.bin, "opencode2")
    assert.equal(oc2.ready.source, "Ask anything\u2026")
  } finally { await rm(home, { recursive: true, force: true }) }
})

/**
 * Secondary delivery primitives on a real private tmux server: exact-pane routing across same-named
 * sessions, GUI suppression, dead/lost targets, revalidation before paste, and abortable cancellation.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { MailboxOperations, canonicalJson, openWriter } from "@ttt/board"
import { DEFAULT_TMUX_OPTIONS, Tmux, TmuxError, TmuxFailure, createRunner } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { Delivery, DeliveryKind, DeliveryStaleError } from "../src/daemon/delivery.ts"
import { ClosedPaneSweep } from "../src/daemon/sweep.ts"
import { wsFrame, wsFrames } from "../src/daemon/wake.ts"
import { ALICE, BOB, connect, dispose, pids, released, seededHome, send, status, ttt } from "./fixtures/daemon.ts"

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

/** Fast pacing config plus Alice bound to `pane`; returns a DB handle the caller closes. */
async function bindAlice(home: string, tmux: Tmux, paneId: string, pacing = { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 }): Promise<DatabaseSync> {
  await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, tmux: pacing }))
  const { server, session, pane } = await tmux.identity.evidence(paneId)
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${randomUUID()}','${ALICE.teammateId}','tmux',
    '${canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane })}',1,'2026-11-11T00:00:00.000Z')`)
  return db
}

test("delivery primitives: exact pane, GUI drop, aborted prepare, moved seat, dead and absent panes", async() => {
  const { socket, tmux, a, b } = await twinServer("route")
  const delivery = new Delivery(tmux, TIMING)
  const prepared = await delivery.prepare(a)
  assert.deepEqual([prepared.kind, prepared.evidence.pane.id], [DeliveryKind.Ready, a])
  await delivery.deliver(prepared, "MARK-A")
  await sleep(100)
  assert.match(await screenOf(socket, a), /MARK-A/)
  assert.doesNotMatch(await screenOf(socket, b), /MARK-A/, "the same-named seat in another session gets nothing")

  await raw(socket, "set-option", "-p", "-t", b, "@ttt_gui", "1")
  const gui = await delivery.prepare(b)
  assert.equal(gui.kind, DeliveryKind.Gui)
  await delivery.deliver(gui, "MARK-GUI")
  await assert.rejects(delivery.prepare(a, AbortSignal.abort()), { name: "AbortError" })

  await raw(socket, "new-window", "-d", "-t", "A:", "-n", "SPARE", "sh")
  const moving = await delivery.prepare(a)
  await raw(socket, "join-pane", "-s", a, "-t", (await raw(socket, "display-message", "-p", "-t", "A:SPARE", "#{window_id}")).trim())
  await assert.rejects(delivery.deliver(moving, "MARK-STALE"), DeliveryStaleError)
  await sleep(50)
  assert.doesNotMatch(`${await screenOf(socket, a)}${await screenOf(socket, b)}`, /MARK-(GUI|STALE)/)

  await raw(socket, "set-option", "-p", "-t", a, "remain-on-exit", "on")
  await raw(socket, "send-keys", "-t", a, "exit", "Enter")
  await sleep(150)
  await assert.rejects(delivery.deliver(await delivery.prepare(a), "MARK-DEAD"), (error: unknown) => error instanceof TmuxError && error.code === TmuxFailure.PaneDead)
  await raw(socket, "kill-pane", "-t", a)
  await assert.rejects(delivery.prepare(a), /not in the verified inventory/)
})

test("T5 sweep: a closed pane or agy chat with no mail due loses its binding; the chat binding and live seats stay", async() => {
  const { home } = await seededHome()
  const { tmux, a, b } = await twinServer("sweep")
  const writer = openWriter(join(home, "ttt.sqlite"))
  const mail = new MailboxOperations(writer, { configRevision: "a".repeat(64) })
  const sweep = new ClosedPaneSweep(async(job) => mail.delivery(job, { clock: { bootId: "b", uptimeMs: 0, wallMs: Date.now() }, socket: "sweep", live: [] }), options, join(home, "presence"), 50)
  try {
    const seat = async(pane: string) => { const { server, session, pane: p } = await tmux.identity.evidence(pane)
      return canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane: p }) }
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${randomUUID()}','${ALICE.teammateId}','tmux','${await seat(a)}',1,'2026-11-11T00:00:00.000Z'),
      ('${randomUUID()}','${ALICE.teammateId}','claude','chat-a',1,'2026-11-11T00:00:00.000Z'),
      ('${randomUUID()}','${BOB.teammateId}','tmux','${await seat(b)}',1,'2026-11-11T00:00:00.000Z'),
      ('${randomUUID()}','${BOB.teammateId}','antigravity','g-live',1,'2026-11-11T00:00:00.000Z')`)
    // agy holds its chat's presence lock with flock while it lives; `held` plays that process.
    await mkdir(join(home, "presence"))
    await writeFile(join(home, "presence", "g-live.lock"), "")
    const held = execFile("flock", ["--no-fork", "-x", join(home, "presence", "g-live.lock"), "sleep", "30"])
    await sleep(200)
    const active = () => db.prepare("select t.name || ':' || b.kind as k, b.active from runtime_bindings b join teammates t on t.id=b.teammate_id order by k").all().map((row) => `${String(row["k"])}=${String(row["active"])}`)
    sweep.start()
    await raw(`ttt-delivery-${process.pid}-sweep`, "kill-pane", "-t", a)
    for (const deadline = Date.now() + 5000; active().includes("Alice:tmux=1") && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(active(), ["Alice:claude=1", "Alice:tmux=0", "Bob:antigravity=1", "Bob:tmux=1"])
    held.kill()
    for (const deadline = Date.now() + 5000; active().includes("Bob:antigravity=1") && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(active(), ["Alice:claude=1", "Alice:tmux=0", "Bob:antigravity=0", "Bob:tmux=1"])
    db.close()
  } finally { await sweep.stop(); writer.close(); await dispose(home) }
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
    const bobPane = () => db.prepare("select active from runtime_bindings where teammate_id=? and kind='tmux'").get(BOB.teammateId)?.["active"]
    for (const deadline = Date.now() + 5000; bobPane() !== 0 && Date.now() < deadline;) await sleep(100)
    assert.deepEqual([row(BOB.teammateId).notified, row(BOB.teammateId).attempts! >= 1, bobPane()], [null, true, 0], "a closed seat is released; its mail waits unread")
    await sleep(1500)
    assert.equal((await screenOf(socket, a)).match(/1 new from Bob/g)?.length, 1, "the completed batch is never pasted again")
    db.close()
  } finally { await dispose(home) }
})

test("ACC-27 failures: a hung paste is reaped and retried; a kill before acceptance pastes once, after acceptance at most once more", async() => {
  const { home, incarnation } = await seededHome()
  const { tmux, a } = await twinServer("faults")
  const shim = join(home, "shim")
  const path = process.env["PATH"]
  try {
    // A pass-through tmux whose paste-buffer can hang (before acceptance) or land then hang (after acceptance).
    const real = (await exec("sh", ["-c", "command -v tmux"])).stdout.trim()
    await mkdir(shim)
    await writeFile(join(shim, "tmux"), `#!/bin/sh\nd=${shim}\nm=$(cat $d/mode 2>/dev/null)\ncase " $* " in *" paste-buffer "*)
  [ "$m" = after ] && ${real} "$@" && echo >> $d/pastes
  [ -n "$m" ] && echo $$ > $d/pid && exec sleep 60
  echo >> $d/pastes;; esac\nexec ${real} "$@"\n`, { mode: 0o755 })
    process.env["PATH"] = `${shim}:${path ?? ""}`
    const mode = (value: string) => writeFile(join(shim, "mode"), value)
    const hung = async(): Promise<number> => {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        await sleep(50)
        const pid = Number(await readFile(join(shim, "pid"), "utf8").catch(() => "0"))
        if (pid > 0) { await rm(join(shim, "pid")); return pid }
      }
      throw new Error("no paste attempt")
    }
    const gone = async(pid: number, ms: number) => {
      for (const deadline = Date.now() + ms; Date.now() < deadline;) { try { process.kill(pid, 0) } catch { return } await sleep(50) }
      assert.fail(`paste child ${pid} survived`)
    }
    const crash = async(pid: number) => {
      for (const owner of await pids(`ttt-candidate ${home}`)) process.kill(owner, "SIGKILL")
      process.kill(pid, "SIGKILL")
      await gone(pid, 2000)
      await released(home)
    }
    const pastes = async() => (await readFile(join(shim, "pastes"), "utf8").catch(() => "")).length
    const db = await bindAlice(home, tmux, a)
    const fact = () => ({ ...db.prepare(`select r.state, r.notified_at as notified, d.batch_ms as batch, d.attempts, d.token from receipts r
      left join deliveries d on d.message_id=r.message_id and d.recipient_id=r.recipient_id order by r.rowid desc limit 1`).get() }) as { state: string; notified: string | null; batch: number | null; attempts: number | null; token: string | null }
    const post = async() => {
      const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
      const peer = connect(home)
      peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: BOB, targets: [ALICE], body: "x" } })
      assert.equal((await peer.next())["outcome"], "committed")
      peer.end()
    }
    const delivered = async() => { for (const deadline = Date.now() + 15_000; fact().notified === null && Date.now() < deadline;) await sleep(100) }

    await mode("before")
    await post()
    const batch = fact().batch
    const first = await hung()
    await gone(first, 8000) // deliver deadline max(5 s, pacing + 2 s), then the runner kills its child
    for (const deadline = Date.now() + 2000; fact().token !== null && Date.now() < deadline;) await sleep(50)
    assert.deepEqual([fact().notified, fact().token, fact().attempts! >= 1, fact().batch], [null, null, true, batch], "the hung attempt records a retry and keeps its batch")
    await crash(await hung())
    await mode("")
    status(await ttt(home, "daemon", "start"))
    await delivered()
    assert.deepEqual([await pastes(), fact().state], [1, "unread"], "a kill before acceptance leaves exactly one paste")

    await mode("after")
    await post()
    await crash(await hung())
    await mode("")
    status(await ttt(home, "daemon", "start"))
    await delivered()
    assert.deepEqual([await pastes(), fact().state], [3, "unread"], "a kill after acceptance adds at most one duplicate; nothing is read or ACKed")
    db.close()
  } finally {
    process.env["PATH"] = path
    await dispose(home)
  }
}, 120_000)

test("ACC-27 busy seat: urgent skips quiet, normal waits out the 15 s quiet cap, stop mid-attempt records a retry", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a } = await twinServer("busy")
  try {
    await raw(socket, "respawn-pane", "-k", "-t", a, "sh -c 'while :; do date +%N; sleep 0.1; done'")
    const db = await bindAlice(home, tmux, a)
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

test("pacing above the five second floor still completes one paste", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a } = await twinServer("pacing")
  try {
    const db = await bindAlice(home, tmux, a, { inputSettleMs: 100, postPasteMs: 4500, enterPresses: 1, postSendMs: 600 })
    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const peer = connect(home)
    const started = Date.now()
    const toAlice = send(store, "")
    peer.send({ callId: randomUUID(), ...toAlice, input: { ...toAlice.input, actor: BOB, targets: [ALICE], body: "slow pacing" } })
    assert.equal((await peer.next())["outcome"], "committed")
    peer.end()
    const row = (): { notified: string | null } => db.prepare("select notified_at as notified from receipts where recipient_id=?").get(ALICE.teammateId) as { notified: string | null }
    for (const deadline = Date.now() + 12_000; row().notified === null && Date.now() < deadline;) await sleep(100)
    assert.ok(row().notified !== null, "the paste completed under the pacing-aware deadline")
    assert.ok(Date.now() - started >= 5000, "the 5 s floor was not used as the deadline")
    assert.match(await screenOf(socket, a), /ttt: 1 new from Bob/)
    db.close()
  } finally { await dispose(home) }
}, 60_000)

test("ACC-62/63/66 a routed chat is woken instead of pasted; a refusal logs once and falls back to the pane; wake.enabled false pastes", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a, b } = await twinServer("wake")
  const requests: { method?: string | undefined; url: string; auth: string; body: { id: string; text: string; delivery: string } }[] = []
  let answer = 200
  const service = createServer((req, res) => {
    let text = ""
    req.on("data", (chunk: Buffer) => { text += chunk.toString() })
    req.on("end", () => { requests.push({ ...(req.method === "POST" ? {} : { method: req.method }), url: req.url ?? "", auth: req.headers.authorization ?? "", body: JSON.parse(text || "{}") as never }); res.statusCode = answer; res.end() })
  })
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve))
  const fake = join(home, "fake")
  // ACC-68 (TASK-61): the control socket speaks WebSocket JSON-RPC; turn/start answers a turn id or, when `rpcFail`, an error.
  const rpcs: { method: string; params?: { threadId?: string; input?: { text: string }[] } }[] = []
  let rpcFail = false
  const control = createNetServer((conn) => {
    let buffer: Buffer = Buffer.alloc(0), open = false
    conn.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!open) {
        const end = buffer.indexOf("\r\n\r\n")
        if (end < 0) return
        conn.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
        buffer = buffer.subarray(end + 4); open = true
      }
      const { frames, rest } = wsFrames(buffer)
      buffer = rest
      for (const { payload } of frames) {
        const rpc = JSON.parse(payload.toString()) as { id?: number; method: string }
        rpcs.push(rpc)
        if (rpc.id === undefined) continue
        const reply = rpc.method === "turn/start" && rpcFail ? { error: { code: -32600, message: "thread not found: t1" } } : { result: { turn: { id: "turn-1" } } }
        conn.write(wsFrame(JSON.stringify({ id: rpc.id, ...reply }), false))
      }
    })
  })
  const path = process.env["PATH"]
  try {
    await mkdir(join(fake, "app-server-control"), { recursive: true })
    await writeFile(join(fake, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${(service.address() as AddressInfo).port}`, password: "pw-secret" }), { mode: 0o600 })
    await writeFile(join(fake, "codex"), `#!/bin/sh\necho "$CODEX_HOME $*" >> ${fake}/calls\n[ -f ${fake}/fail ] && exit 1\necho "Queued message"\n`, { mode: 0o755 })
    const db = await bindAlice(home, tmux, a)
    const { server, session, pane } = await tmux.identity.evidence(b)
    const chat = (kind: string, id: string, route: object) => { db.exec(`update runtime_bindings set active=0 where teammate_id='${ALICE.teammateId}' and kind<>'tmux';
      insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at,route) values ('${randomUUID()}','${ALICE.teammateId}','${kind}','${id}',1,'2026-11-11T00:00:00.000Z','${canonicalJson(route)}')`) }
    chat("opencode", "o1", { registration: join(fake, "service.json") })
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${randomUUID()}','${BOB.teammateId}','tmux',
      '${canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane })}',1,'2026-11-11T00:00:00.000Z')`)
    process.env["PATH"] = `${fake}:${path ?? ""}`
    let store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const post = async(to: typeof ALICE, priority = "normal"): Promise<string> => {
      const peer = connect(home)
      const from = to === ALICE ? BOB : ALICE
      peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: from, targets: [to], subject: "SUBJ", body: "BODY-SECRET", priority } })
      const done = (await peer.next()) as { result: { data: { message: { messageId: string } } } }
      peer.end()
      return done.result.data.message.messageId
    }
    const notified = async(id: string): Promise<void> => {
      const row = () => db.prepare("select notified_at as n, state from receipts where message_id=?").get(id) as { n: string | null; state: string }
      for (const deadline = Date.now() + 15_000; row().n === null && Date.now() < deadline;) await sleep(100)
      assert.deepEqual([row().n !== null, row().state], [true, "unread"], `${id} notified, never read`)
    }
    const log = async() => (await readFile(join(home, "logs", "daemon.log"), "utf8")).split("\n").filter((line) => line.includes("wake for Alice"))

    // ACC-62: normal queues, urgent steers, each with the notice text only; P (Bob) keeps the paste; A's pane stays clean.
    await notified(await post(ALICE))
    await notified(await post(ALICE, "urgent"))
    await notified(await post(BOB))
    assert.deepEqual(requests.map((r) => [r.url, r.auth, r.body.delivery]), [["/api/session/o1/synthetic", `Basic ${Buffer.from("opencode:pw-secret").toString("base64")}`, "queue"],
      ["/api/session/o1/synthetic", requests[0]!.auth, "steer"]])
    assert.match(requests[0]!.body.text, /^ttt: 1 new from Bob\(1\); 1 unread\. Run: ttt read \(none left means already read\)$/)
    assert.ok(requests.every((r) => !/SUBJ|BODY-SECRET/.test(r.body.text)), "never subject or body")
    assert.ok(requests.every((r) => /^msg_[0-9a-f]{12}[0-9a-f]{14}$/.test(r.body.id)), "OpenCode message ID shape")
    assert.match(await screenOf(socket, b), /ttt: 1 new from Alice\(1\)/)
    assert.doesNotMatch(await screenOf(socket, a), /ttt:/)
    // Mail read before OpenCode delivered the queued wake: the next claim withdraws it from the chat's inbox.
    db.exec(`update receipts set state='read', read_at='2026-11-11T00:00:00.000Z' where recipient_id='${ALICE.teammateId}'`)
    await notified(await post(BOB))
    for (const deadline = Date.now() + 5000; requests.length < 3 && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(requests.slice(2).map((r) => [r.method, r.url]), [["DELETE", `/api/session/o1/inbox/${requests[0]!.body.id}`]], "only the queued wake is withdrawn")
    answer = 500
    await notified(await post(ALICE))
    await notified(await post(ALICE))
    assert.equal((await screenOf(socket, a)).match(/ttt: 1 new from Bob/g)?.length, 2, "refused wakes fall back to the pane")
    assert.deepEqual(await log(), ["ttt: wake for Alice refused: OpenCode service answered HTTP 500"], "logged once per binding")

    // ACC-63: codex queue with the stored CODEX_HOME and cwd; exit 1 and a missing control socket refuse.
    chat("codex", "t1", { codexHome: fake, cwd: "/work" })
    await new Promise<void>((resolve) => control.listen(join(fake, "app-server-control", "app-server-control.sock"), resolve))
    await notified(await post(ALICE))
    await notified(await post(ALICE, "urgent"))
    rpcFail = true
    await notified(await post(ALICE, "urgent"))
    assert.deepEqual(rpcs.map((r) => [r.method, r.params?.threadId, r.params?.input?.[0]?.text.startsWith("ttt: URGENT from Bob")]),
      Array(2).fill([["initialize", undefined, undefined], ["initialized", undefined, undefined], ["turn/start", "t1", true]]).flat(), "urgent steers by turn/start")
    await writeFile(join(fake, "fail"), "")
    await notified(await post(ALICE))
    await new Promise((resolve) => control.close(resolve))
    await notified(await post(ALICE))
    assert.deepEqual((await readFile(join(fake, "calls"), "utf8")).split("\n").filter(Boolean).map((line) => line.replace(/--message .*/, "--message")),
      Array(3).fill(`${fake} queue --thread t1 --cd /work --message`), "a failed turn/start queues; no call without the control socket")
    assert.deepEqual((await log()).slice(1), ["ttt: wake for Alice refused: codex queue failed (1)", `ttt: wake for Alice refused: no Codex app-server control socket at ${join(fake, "app-server-control", "app-server-control.sock")}`])
    const logged = await readFile(join(home, "logs", "daemon.log"), "utf8")
    assert.match(logged, /ttt: codex turn\/start failed \(turn\/start: thread not found: t1\); queueing the urgent wake/)
    assert.ok(!/pw-secret|BODY-SECRET/.test(logged), "no secret or body in the log")

    // agy: agentapi with the route file's server; normal mail only when the Stop hook marked the chat idle.
    const route = join(fake, "antigravity-g1.route")
    await writeFile(route, JSON.stringify({ address: "127.0.0.1:9", token: "csrf-secret" }), { mode: 0o600 })
    await writeFile(join(fake, "agentapi"), `#!/bin/sh\necho "$ANTIGRAVITY_LS_ADDRESS $ANTIGRAVITY_CSRF_TOKEN $1 $2" >> ${fake}/agy\n[ -f ${fake}/fail ] && { echo '{"error":"Unauthenticated: missing CSRF token"}'; exit 1; }\necho '{"response":{}}'\n`, { mode: 0o755 })
    chat("antigravity", "g1", { file: route, agentapi: join(fake, "agentapi") })
    const agyCalls = async() => (await readFile(join(fake, "agy"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => line.replace(/ ttt: .*/, ""))
    await notified(await post(ALICE))
    assert.deepEqual(await agyCalls(), [], "a busy chat gets the notice from its hooks")
    await writeFile(join(fake, "antigravity-g1.idle"), "")
    await notified(await post(ALICE))
    await notified(await post(ALICE, "urgent"))
    assert.deepEqual(await agyCalls(), Array(2).fill("127.0.0.1:9 csrf-secret send-message g1"), "idle normal wakes and clears the mark; urgent always")
    await writeFile(join(fake, "fail"), "")
    await notified(await post(ALICE, "urgent"))
    assert.deepEqual((await log()).at(-1), "ttt: wake for Alice refused: agentapi failed (1): Unauthenticated: missing CSRF token")
    assert.ok(!(await readFile(join(home, "logs", "daemon.log"), "utf8")).includes("csrf-secret"), "no token in the log")

    // ACC-66: wake off; the routed chat is never called and the pane gets the v0.2.3 paste.
    await rm(join(fake, "fail"))
    await ttt(home, "daemon", "stop")
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, wake: { enabled: false }, tmux: { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 } }))
    store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const calls = await readFile(join(fake, "calls"), "utf8")
    await notified(await post(ALICE))
    assert.equal(await readFile(join(fake, "calls"), "utf8"), calls)
    assert.equal((await screenOf(socket, a)).match(/ttt: 1 new from Bob/g)?.length, 6, "five refusals and the wake-off send pasted")
    db.close()
  } finally {
    process.env["PATH"] = path
    service.close()
    await dispose(home)
  }
}, 120_000)

/**
 * Secondary delivery primitives on a real private tmux server: exact-pane routing across same-named
 * sessions, GUI suppression, dead/lost targets, revalidation before paste, and abortable cancellation.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { MailboxScheduler } from "@ttt/board"
import { EngineStore } from "@ttt/engine"
import { ModuleRegistry, canonicalJson } from "@ttt/core"
import { ClosedPaneSweep } from "@ttt/daemon"
import { createHarnessesModule } from "@ttt/harnesses"
import { DEFAULT_TMUX_OPTIONS, Tmux, createRunner, createTmuxModule } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { ALICE, BOB, codexControlServer, connect, dispose, pids, released, seededHome, send, status, ttt } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const SERVERS: string[] = []
const PACING = { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 }
const options: TmuxOptions = { ...DEFAULT_TMUX_OPTIONS, ...PACING }
const AT = "2026-11-11T00:00:00.000Z"
type Store = { incarnation: string; configRevision: string }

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
  await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "MAIN", "-x", "80", "-y", "24", "dd of=/dev/null status=none")
  await raw(socket, "new-session", "-d", "-s", "B", "-n", "MAIN", "-x", "80", "-y", "24", "dd of=/dev/null status=none")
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

/** The stored tmux descriptor of a live pane. */
async function seatOf(tmux: Tmux, paneId: string): Promise<string> {
  const { server, session, pane } = await tmux.identity.evidence(paneId)
  return canonicalJson({ version: 1, kind: "tmux", server, session: { id: session.id, created: session.created }, pane })
}

function bind(db: DatabaseSync, teammate: string, kind: string, descriptor: string, route?: object): void {
  db.prepare("insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at,route) values (?,?,?,?,1,?,?)")
    .run(randomUUID(), teammate, kind, descriptor, AT, route === undefined ? null : canonicalJson(route))
}

/** Fast pacing config plus Alice bound to `pane`; returns a DB handle the caller closes. */
async function bindAlice(home: string, tmux: Tmux, paneId: string): Promise<DatabaseSync> {
  await writeFile(join(home, "config.json"), JSON.stringify({ tmux: PACING }))
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  bind(db, ALICE.teammateId, "tmux", await seatOf(tmux, paneId))
  return db
}

const start = async(home: string, incarnation: string): Promise<Store> => ({ incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision })

/** One committed reply-needed send from `from` to `to` on its own socket; returns the message ID. */
async function post(home: string, store: Store, input: object = {}, from = BOB, to = ALICE): Promise<string> {
  const peer = connect(home)
  peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: from, targets: [to], body: "x", replyExpected: true, ...input } })
  const done = (await peer.next()) as { outcome: string; result: { data: { message: { messageId: string } } } }
  peer.end()
  assert.equal(done.outcome, "committed", JSON.stringify(done))
  return done.result.data.message.messageId
}

test("T5 sweep: a closed pane or agy chat with no mail due loses its binding; the chat binding and live seats stay", async() => {
  const { home } = await seededHome()
  const { tmux, a, b } = await twinServer("sweep")
  const writer = new EngineStore(join(home, "ttt.sqlite")).openWriter()
  const mail = new MailboxScheduler(writer, { configRevision: "a".repeat(64) })
  const registry = new ModuleRegistry()
  registry.add(createTmuxModule({ tmux: options }))
  registry.add(createHarnessesModule({ antigravityPresenceDir: join(home, "presence") }))
  const sweep = new ClosedPaneSweep(async(job) => mail.delivery(job, { clock: { bootId: "b", uptimeMs: 0, wallMs: Date.now() }, socket: "sweep", live: [] }), registry, 50)
  try {
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    for (const [who, kind, descriptor] of [[ALICE, "tmux", await seatOf(tmux, a)], [ALICE, "claude", "chat-a"], [BOB, "tmux", await seatOf(tmux, b)], [BOB, "antigravity", "g-live"]] as const) bind(db, who.teammateId, kind, descriptor)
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
    const store = await start(home, incarnation)
    const binding = randomUUID()
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.exec(`insert into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ('${binding}','${ALICE.teammateId}','tmux','d','1','2026-11-11T00:00:00.000Z')`)
    db.close()
    const notice = async(socket: ReturnType<typeof connect>) => {
      socket.send({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation, op: "notices", input: { bindings: [binding], max: 10 } })
      const [found] = ((await socket.next()) as { result: { data: { bindings: { eligible: number; suppressed: number }[] } } }).result.data.bindings
      return [found?.eligible, found?.suppressed]
    }
    const asked = await post(home, store, { body: "q" })
    const alice = connect(home)
    const { subject: _, ...input } = send(store, "answer").input
    alice.send({ ...send(store, ""), op: "reply", input: { ...input, targets: [BOB], inReplyTo: asked, audience: "sender", wait: { waitId: randomUUID(), seconds: 60 } }, callId: randomUUID() })
    const replied = await alice.next()
    assert.equal(replied["outcome"], "committed", JSON.stringify(replied))
    const observer = connect(home)
    assert.deepEqual(await notice(observer), [0, 1], "the live claim covers its thread")
    alice.end()
    await sleep(100)
    assert.deepEqual(await notice(observer), [1, 0], "disconnect exposes the mail at the next lookup")
    observer.end()
  } finally { await dispose(home) }
})

test("ACC-27/ACC-23 through the daemon: a due batch pastes once into the bound seat; a lost seat retries without starving it", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a } = await twinServer("daemon")
  try {
    // Alice is bound to pane A; Bob's binding names a pane that no longer exists.
    const db = await bindAlice(home, tmux, a)
    bind(db, BOB.teammateId, "tmux", (await seatOf(tmux, a)).replace(`"${a}"`, "\"%999\""))
    const store = await start(home, incarnation)
    await post(home, store, { body: "q" })
    await post(home, store, { body: "to bob" }, ALICE, BOB)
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
    const postX = async() => post(home, await start(home, incarnation))
    const delivered = async() => { for (const deadline = Date.now() + 15_000; fact().notified === null && Date.now() < deadline;) await sleep(100) }

    await mode("before")
    await postX()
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
    await postX()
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
    const store = await start(home, incarnation)
    const postP = (priority: string): Promise<string> => post(home, store, { body: priority, priority })
    const fact = (id: string) => ({ ...db.prepare(`select r.notified_at as notified, d.token, d.attempts, d.retry_ms as retry from receipts r
      left join deliveries d on d.message_id=r.message_id and d.recipient_id=r.recipient_id where r.message_id=?`).get(id) }) as { notified: string | null; token: string | null; attempts: number | null; retry: number | null }
    const until = async(check: () => boolean, ms: number): Promise<number> => {
      const start = Date.now()
      while (!check() && Date.now() - start < ms) await sleep(100)
      assert.ok(check())
      return Date.now() - start
    }
    const urgent = await postP("urgent")
    assert.ok(await until(() => fact(urgent).notified !== null, 5000) < 5000, "urgent pastes into a busy seat without the quiet gate")
    // ACC-72: three-way recheck after quiet wait (read dropped, wait-covered released without retry penalty, remaining summary rebuilt).
    const [m1, m2, m3] = await Promise.all([postP("normal"), postP("normal"), postP("normal")])
    await until(() => fact(m1).token !== null && fact(m2).token !== null && fact(m3).token !== null, 5000)
    db.prepare("update receipts set state='read', read_at='2026-11-11T00:00:00.000Z' where message_id=?").run(m1)
    const waiter = connect(home)
    const { subject: _, ...replyIn } = send(store, "wait").input
    waiter.send({ ...send(store, ""), op: "reply", input: { ...replyIn, targets: [BOB], inReplyTo: m2, audience: "sender", wait: { waitId: randomUUID(), seconds: 60 } }, callId: randomUUID() })
    assert.equal((await waiter.next())["outcome"], "committed")
    assert.ok(await until(() => fact(m3).notified !== null, 25_000) >= 15_000, "1 s quiet window + the 15 s screen quiet cap")
    assert.deepEqual([fact(m1).notified, fact(m1).attempts], [null, null], "read mail dropped before paste")
    assert.deepEqual(fact(m2), { notified: null, token: null, attempts: 0, retry: null }, "wait-covered mail released without retry penalty")
    assert.match(await screenOf(socket, a), /ttt: 1 new from Bob\(1\); 3 unread\. Run: ttt read/, "summary rebuilt from eligible refs only")
    waiter.end()
    await until(() => fact(m2).token !== null, 5000)
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    assert.deepEqual([fact(m2).notified, fact(m2).token, fact(m2).attempts, fact(m2).retry !== null], [null, null, 1, true], "drain aborts resumed attempt and records its retry")
    db.close()
  } finally { await dispose(home) }
}, 60_000)

test("ACC-62/63/66 a routed chat is woken with the mail in full instead of pasted; a refusal logs once and falls back to the pane; wake.enabled false pastes", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a, b } = await twinServer("wake")
  const requests: { url: string; auth: string; body: { id: string; text: string; delivery: string } }[] = []
  let answer = 200
  const service = createServer((req, res) => {
    let text = ""
    req.on("data", (chunk: Buffer) => { text += chunk.toString() })
    req.on("end", () => {
      requests.push({ url: req.url ?? "", auth: req.headers.authorization ?? "", body: JSON.parse(text || "{}") as never })
      res.statusCode = answer; res.end()
    })
  })
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve))
  const fake = join(home, "fake")
  // ACC-68 (TASK-61): the control socket speaks WebSocket JSON-RPC. thread/read answers `thread` status, turn/start a
  // turn id or, when `rpcFail`, an error.
  const rpcs: { method: string; params?: { threadId?: string; cwd?: string; input?: { text: string }[] } }[] = []
  let rpcFail = false
  let thread = "notLoaded"
  const control = codexControlServer((rpc) => {
    rpcs.push(rpc)
    if (rpc.method === "thread/read") return { result: { thread: { status: { type: thread } } } }
    if (rpc.method === "thread/resume") { thread = "idle"; return { result: {} } }
    return rpc.method === "turn/start" && rpcFail ? { error: { code: -32600, message: "thread not found: t1" } } : { result: { turn: { id: "turn-1" } } }
  })
  const path = process.env["PATH"]
  try {
    await mkdir(join(fake, "app-server-control"), { recursive: true })
    await writeFile(join(fake, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${(service.address() as AddressInfo).port}`, password: "pw-secret" }), { mode: 0o600 })
    await writeFile(join(fake, "codex"), `#!/bin/sh\necho "$CODEX_HOME $*" >> ${fake}/calls\n[ -f ${fake}/fail ] && exit 1\necho "Queued message"\n`, { mode: 0o755 })
    const db = await bindAlice(home, tmux, a)
    const chat = (kind: string, id: string, route: object) => {
      db.exec(`update runtime_bindings set active=0 where teammate_id='${ALICE.teammateId}' and kind<>'tmux'`)
      bind(db, ALICE.teammateId, kind, id, route)
    }
    chat("opencode", "o1", { registration: join(fake, "service.json") })
    bind(db, BOB.teammateId, "tmux", await seatOf(tmux, b))
    process.env["PATH"] = `${fake}:${path ?? ""}`
    let store = await start(home, incarnation)
    const postTo = (to: typeof ALICE, priority = "normal"): Promise<string> =>
      post(home, store, { subject: "SUBJ", body: "BODY-SECRET", priority }, to === ALICE ? BOB : ALICE, to)
    /** A chat wake carries the mail, so its receipts become read; a pane paste only notifies. */
    const notified = async(id: string, state = "read"): Promise<void> => {
      const row = () => db.prepare("select notified_at as n, state from receipts where message_id=?").get(id) as { n: string | null; state: string }
      for (const deadline = Date.now() + 15_000; row().n === null && Date.now() < deadline;) await sleep(100)
      assert.deepEqual([row().n !== null, row().state], [true, state], `${id} notified, ${state}`)
    }
    const log = async() => (await readFile(join(home, "logs", "daemon.log"), "utf8")).split("\n").filter((line) => line.includes("wake for Alice"))

    // ACC-62: normal queues, urgent steers, each with the mail in full; P (Bob) keeps the one-line paste; A's pane stays clean.
    const fyi = await post(home, store, { body: "FYI-RIDES", replyExpected: false })
    await sleep(2500)
    assert.equal(requests.length, 0, "FYI mail alone never wakes")
    const t0 = Date.now()
    await notified(await postTo(ALICE))
    assert.ok(Date.now() - t0 >= 900, "reply-needed mail waits for the quiet window")
    await notified(fyi)
    await notified(await postTo(ALICE, "urgent"))
    await notified(await postTo(BOB), "unread")
    assert.deepEqual(requests.map((r) => [r.url, r.auth, r.body.delivery]), [["/api/session/o1/synthetic", `Basic ${Buffer.from("opencode:pw-secret").toString("base64")}`, "queue"],
      ["/api/session/o1/synthetic", requests[0]!.auth, "steer"]])
    assert.match(requests[0]!.body.text, /FYI-RIDES[^]*BODY-SECRET/, "the wake carries all due mail, FYI riding along")
    assert.ok(requests.every((r) => /^msg_[0-9a-f]{12}[0-9a-f]{14}$/.test(r.body.id)), "OpenCode message ID shape")
    assert.match(await screenOf(socket, b), /ttt: 1 new from Alice\(1\)/)
    assert.doesNotMatch(await screenOf(socket, b), /BODY-SECRET/, "a pane paste carries no body")
    assert.doesNotMatch(await screenOf(socket, a), /ttt:/)
    // Quiet window: a burst 0.6 s apart wakes once, 1 s after the newest message.
    const burst = [await postTo(ALICE)]
    await sleep(600)
    burst.push(await postTo(ALICE))
    for (const id of burst) await notified(id)
    assert.equal(requests.length, 3, "one wake for the burst")
    chat("opencode", "o1", { registration: join(fake, "service.json") })
    answer = 500
    await notified(await postTo(ALICE), "unread")
    await notified(await postTo(ALICE), "unread")
    assert.equal((await screenOf(socket, a)).match(/ttt: 1 new from Bob/g)?.length, 2, "refused wakes fall back to the pane")
    assert.deepEqual(await log(), ["ttt: wake for Alice refused: OpenCode service answered HTTP 500"], "logged once per binding")

    // ACC-63: an unloaded thread (TUI closed) is resumed in the stored cwd and gets a turn; an idle one gets a turn; a busy
    // one queues normal mail and steers urgent mail; a failed turn/start queues; exit 1 and a missing socket refuse.
    chat("codex", "t1", { codexHome: fake, cwd: "/work" })
    await new Promise<void>((resolve) => control.listen(join(fake, "app-server-control", "app-server-control.sock"), resolve))
    const rpcCalls = (): string[] => rpcs.splice(0).map((r) => r.method).filter((m) => !m.startsWith("initialize"))
    await notified(await postTo(ALICE))
    assert.deepEqual(rpcs.find((r) => r.method === "thread/resume")?.params, { threadId: "t1", cwd: "/work", excludeTurns: true })
    assert.deepEqual(rpcCalls(), ["thread/read", "thread/resume", "turn/start"], "unloaded: resume, then a turn")
    await notified(await postTo(ALICE))
    assert.deepEqual(rpcCalls(), ["thread/read", "turn/start"], "idle: a turn")
    thread = "active"
    await notified(await postTo(ALICE))
    assert.deepEqual(rpcCalls(), ["thread/read"], "busy normal mail queues")
    await notified(await postTo(ALICE, "urgent"))
    assert.deepEqual(rpcCalls(), ["thread/read", "turn/start"], "busy urgent mail steers")
    rpcFail = true
    await notified(await postTo(ALICE, "urgent"))
    assert.deepEqual(rpcCalls(), ["thread/read", "turn/start"])
    await writeFile(join(fake, "fail"), "")
    await notified(await postTo(ALICE), "unread")
    await new Promise((resolve) => control.close(resolve))
    await notified(await postTo(ALICE), "unread")
    assert.deepEqual((await readFile(join(fake, "calls"), "utf8")).split("\n").filter((line) => line.includes(" queue --thread")).map((line) => line.replace(/--message .*/, "--message")),
      Array(3).fill(`${fake} queue --thread t1 --cd /work --message`), "busy and failed wakes queue; no call without the control socket")
    assert.deepEqual((await log()).slice(1), ["ttt: wake for Alice refused: codex queue failed (1)", `ttt: wake for Alice refused: no Codex app-server control socket at ${join(fake, "app-server-control", "app-server-control.sock")}`])
    const logged = await readFile(join(home, "logs", "daemon.log"), "utf8")
    assert.match(logged, /ttt: codex turn\/start failed \(turn\/start: thread not found: t1\); queueing the wake/)
    assert.ok(!/pw-secret|BODY-SECRET/.test(logged), "no secret or body in the log")

    // agy: agentapi with the route file's server; normal mail only when the Stop hook marked the chat idle.
    await rm(join(fake, "fail"))
    const route = join(fake, "antigravity-g1.route")
    await writeFile(route, JSON.stringify({ address: "127.0.0.1:9", token: "csrf-secret" }), { mode: 0o600 })
    await writeFile(join(fake, "agentapi"), `#!/bin/sh\necho "$ANTIGRAVITY_LS_ADDRESS $ANTIGRAVITY_CSRF_TOKEN $1 $2" >> ${fake}/agy\n[ -f ${fake}/fail ] && { echo '{"error":"Unauthenticated: missing CSRF token"}'; exit 1; }\necho '{"response":{}}'\n`, { mode: 0o755 })
    chat("antigravity", "g1", { file: route, agentapi: join(fake, "agentapi") })
    const agyCalls = async() => (await readFile(join(fake, "agy"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => line.replace(/ ttt: .*/, ""))
    const busyMsg = await postTo(ALICE)
    for (const deadline = Date.now() + 10_000; (db.prepare("select count(*) as n from deliveries where message_id=?").get(busyMsg) as { n: number }).n > 0 && Date.now() < deadline;) await sleep(100)
    const skipped = db.prepare("select notified_at as n, state from receipts where message_id=?").get(busyMsg) as { n: string | null; state: string }
    assert.deepEqual([skipped.n, skipped.state, await agyCalls()], [null, "unread", []], "busy skip clears delivery without acceptance")
    await writeFile(join(fake, "antigravity-g1.idle"), "")
    await notified(await postTo(ALICE))
    await notified(await postTo(ALICE, "urgent"))
    assert.deepEqual(await agyCalls(), Array(2).fill("127.0.0.1:9 csrf-secret send-message g1"), "idle normal wakes and clears the mark; urgent always")
    await writeFile(join(fake, "fail"), "")
    await notified(await postTo(ALICE, "urgent"), "unread")
    assert.deepEqual((await log()).at(-1), "ttt: wake for Alice refused: agentapi failed (1): Unauthenticated: missing CSRF token")
    assert.ok(!(await readFile(join(home, "logs", "daemon.log"), "utf8")).includes("csrf-secret"), "no token in the log")

    // ACC-66: wake off; the routed chat is never called and the pane gets the v0.2.3 paste.
    await rm(join(fake, "fail"))
    await ttt(home, "daemon", "stop")
    await writeFile(join(home, "config.json"), JSON.stringify({ wake: { enabled: false }, tmux: PACING }))
    store = await start(home, incarnation)
    const calls = await readFile(join(fake, "calls"), "utf8")
    await notified(await postTo(ALICE), "unread")
    assert.equal(await readFile(join(fake, "calls"), "utf8"), calls)
    assert.equal((await screenOf(socket, a)).match(/ttt: 1 new from Bob/g)?.length, 5, "four normal refusals and the wake-off send pasted")

    // Old timing keys are accepted, ignored and named once by `config validate`.
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 2, notifyOverrides: { Alice: 1 }, notifyCooldownSeconds: 4, notifyCooldownOverrides: { Bob: 0 }, tmux: PACING }))
    const validate = await ttt(home, "config", "validate")
    assert.equal(validate.stdout, "Configuration valid.\nttt: ignored retired settings notifySeconds, notifyOverrides, notifyCooldownSeconds, notifyCooldownOverrides: normal mail now wakes at turn end; remove them\n")
    status(await ttt(home, "daemon", "restart"))
    db.close()
  } finally {
    process.env["PATH"] = path
    service.close()
    await dispose(home)
  }
}, 120_000)

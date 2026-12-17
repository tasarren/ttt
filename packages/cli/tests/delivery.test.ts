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

import { MailboxOperations, canonicalJson, openWriter } from "@ttt/board"
import { DEFAULT_TMUX_OPTIONS, Tmux, createRunner } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { ClosedPaneSweep } from "../src/daemon/sweep.ts"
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
  await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, notifyCooldownSeconds: 0, tmux: PACING }))
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  bind(db, ALICE.teammateId, "tmux", await seatOf(tmux, paneId))
  return db
}

const start = async(home: string, incarnation: string): Promise<Store> => ({ incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision })

/** One committed send from `from` to `to` on its own socket; returns the message ID. */
async function post(home: string, store: Store, input: object = {}, from = BOB, to = ALICE): Promise<string> {
  const peer = connect(home)
  peer.send({ ...send(store, ""), callId: randomUUID(), input: { ...send(store, "").input, actor: from, targets: [to], body: "x", ...input } })
  const done = (await peer.next()) as { outcome: string; result: { data: { message: { messageId: string } } } }
  peer.end()
  assert.equal(done.outcome, "committed", JSON.stringify(done))
  return done.result.data.message.messageId
}

test("T5 sweep: a closed pane or agy chat with no mail due loses its binding; the chat binding and live seats stay", async() => {
  const { home } = await seededHome()
  const { tmux, a, b } = await twinServer("sweep")
  const writer = openWriter(join(home, "ttt.sqlite"))
  const mail = new MailboxOperations(writer, { configRevision: "a".repeat(64) })
  const sweep = new ClosedPaneSweep(async(job) => mail.delivery(job, { clock: { bootId: "b", uptimeMs: 0, wallMs: Date.now() }, socket: "sweep", live: [] }), options, join(home, "presence"), 50)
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
    assert.ok(await until(() => fact(m3).notified !== null, 25_000) >= 15_000, "1 s batch window + the 15 s quiet cap")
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

test("ACC-62/63/66 a routed chat is woken instead of pasted; a refusal logs once and falls back to the pane; wake.enabled false pastes", async() => {
  const { home, incarnation } = await seededHome()
  const { socket, tmux, a, b } = await twinServer("wake")
  const requests: { method?: string | undefined; url: string; auth: string; at: number; body: { id: string; text: string; delivery: string } }[] = []
  let answer = 200
  const held = { hold: "" as "" | "POST" | "DELETE", release: null as (() => void) | null }
  const service = createServer((req, res) => {
    let text = ""
    req.on("data", (chunk: Buffer) => { text += chunk.toString() })
    req.on("end", () => {
      requests.push({ ...(req.method === "POST" ? {} : { method: req.method }), url: req.url ?? "", auth: req.headers.authorization ?? "", at: Date.now(), body: JSON.parse(text || "{}") as never })
      if (req.method === held.hold) { held.release = () => { res.statusCode = answer; res.end() }; return }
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
    const notified = async(id: string): Promise<void> => {
      const row = () => db.prepare("select notified_at as n, state from receipts where message_id=?").get(id) as { n: string | null; state: string }
      for (const deadline = Date.now() + 15_000; row().n === null && Date.now() < deadline;) await sleep(100)
      assert.deepEqual([row().n !== null, row().state], [true, "unread"], `${id} notified, never read`)
    }
    const log = async() => (await readFile(join(home, "logs", "daemon.log"), "utf8")).split("\n").filter((line) => line.includes("wake for Alice"))

    // ACC-62: normal queues, urgent steers, each with the notice text only; P (Bob) keeps the paste; A's pane stays clean.
    await notified(await postTo(ALICE))
    await notified(await postTo(ALICE, "urgent"))
    await notified(await postTo(BOB))
    assert.deepEqual(requests.map((r) => [r.url, r.auth, r.body.delivery]), [["/api/session/o1/synthetic", `Basic ${Buffer.from("opencode:pw-secret").toString("base64")}`, "queue"],
      ["/api/session/o1/synthetic", requests[0]!.auth, "steer"]])
    assert.match(requests[0]!.body.text, /^ttt: 1 new from Bob\(1\); 1 unread\. Run: ttt read \(none left means already read\)$/)
    assert.ok(requests.every((r) => !/SUBJ|BODY-SECRET/.test(r.body.text)), "never subject or body")
    assert.ok(requests.every((r) => /^msg_[0-9a-f]{12}[0-9a-f]{14}$/.test(r.body.id)), "OpenCode message ID shape")
    assert.match(await screenOf(socket, b), /ttt: 1 new from Alice\(1\)/)
    assert.doesNotMatch(await screenOf(socket, a), /ttt:/)
    // Mail read before OpenCode delivered the queued wake: the next claim withdraws it from the chat's inbox.
    db.exec(`update receipts set state='read', read_at='2026-11-11T00:00:00.000Z' where recipient_id='${ALICE.teammateId}'`)
    await notified(await postTo(BOB))
    for (const deadline = Date.now() + 5000; requests.length < 3 && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(requests.slice(2).map((r) => [r.method, r.url]), [["DELETE", `/api/session/o1/inbox/${requests[0]!.body.id}`]], "only the queued wake is withdrawn")
    // ACC-72: OpenCode queued wake stays queued on partial read, survives daemon restart without secrets, and withdraws on expiry without prior settlement.
    const [o1, o2] = await Promise.all([postTo(ALICE), postTo(ALICE)])
    await notified(o1)
    await notified(o2)
    const wakeRow = db.prepare("select external_id, refs from queued_wakes").get() as { external_id: string; refs: string } | undefined
    assert.ok(wakeRow !== undefined && !wakeRow.refs.includes("pw-secret") && !wakeRow.external_id.includes("pw-secret"))
    db.prepare("update receipts set state='read', read_at='2026-11-11T00:00:00.000Z' where message_id=?").run(o1)
    await notified(await postTo(BOB))
    assert.equal(requests.filter((r) => r.method === "DELETE").length, 1, "partial read keeps queued wake active")
    store = { incarnation, configRevision: status(await ttt(home, "daemon", "restart")).configRevision }
    const waitHeld = async(): Promise<() => void> => {
      for (const deadline = Date.now() + 5000; held.release === null && Date.now() < deadline;) await sleep(50)
      assert.ok(held.release !== null)
      const release = held.release
      held.hold = ""; held.release = null
      return release
    }
    held.hold = "DELETE"
    db.prepare("update messages set expires_at='2020-01-01T00:00:00.000Z' where id=?").run(o2)
    await notified(await postTo(BOB))
    const releaseDel = await waitHeld()
    const urgentStart = Date.now()
    await notified(await postTo(BOB, "urgent"))
    assert.ok(Date.now() - urgentStart < 3000, "held DELETE never stalls an unrelated urgent wake")
    releaseDel()
    for (const deadline = Date.now() + 5000; (db.prepare("select count(*) as n from queued_wakes").get() as { n: number }).n > 0 && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(requests.filter((r) => r.method === "DELETE").at(-1)?.url, `/api/session/o1/inbox/${wakeRow.external_id}`, "expired wake withdrawn after restart without prior settlement")
    // Held POST followed by route clear + binding replacement before finish: old wake still withdraws from original registration even while mail stays unread.
    held.hold = "POST"
    const o3 = await postTo(ALICE)
    const releasePost = await waitHeld()
    const heldId = requests.at(-1)!.body.id
    db.exec(`update runtime_bindings set active=0, route=null where teammate_id='${ALICE.teammateId}' and kind='opencode'`)
    bind(db, ALICE.teammateId, "opencode", "o2", { registration: join(fake, "service.json") })
    releasePost()
    for (const deadline = Date.now() + 5000; !requests.some((r) => r.method === "DELETE" && r.url === `/api/session/o1/inbox/${heldId}`) && Date.now() < deadline;) await sleep(50)
    assert.ok(requests.some((r) => r.method === "DELETE" && r.url === `/api/session/o1/inbox/${heldId}`), "replaced binding withdraws old wake from original registration")
    await notified(o3)
    assert.equal((db.prepare("select count(*) as n from queued_wakes where external_id=?").get(heldId) as { n: number }).n, 0, "withdrawn wake row removed")
    chat("opencode", "o1", { registration: join(fake, "service.json") })
    answer = 500
    await notified(await postTo(ALICE))
    await notified(await postTo(ALICE))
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
    await notified(await postTo(ALICE))
    await new Promise((resolve) => control.close(resolve))
    await notified(await postTo(ALICE))
    assert.deepEqual((await readFile(join(fake, "calls"), "utf8")).split("\n").filter(Boolean).map((line) => line.replace(/--message .*/, "--message")),
      Array(3).fill(`${fake} queue --thread t1 --cd /work --message`), "busy and failed wakes queue; no call without the control socket")
    assert.deepEqual((await log()).slice(1), ["ttt: wake for Alice refused: codex queue failed (1)", `ttt: wake for Alice refused: no Codex app-server control socket at ${join(fake, "app-server-control", "app-server-control.sock")}`])
    const logged = await readFile(join(home, "logs", "daemon.log"), "utf8")
    assert.match(logged, /ttt: codex turn\/start failed \(turn\/start: thread not found: t1\); queueing the wake/)
    assert.ok(!/pw-secret|BODY-SECRET/.test(logged), "no secret or body in the log")

    // agy: agentapi with the route file's server; normal mail only when the Stop hook marked the chat idle.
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
    await notified(await postTo(ALICE, "urgent"))
    assert.deepEqual((await log()).at(-1), "ttt: wake for Alice refused: agentapi failed (1): Unauthenticated: missing CSRF token")
    assert.ok(!(await readFile(join(home, "logs", "daemon.log"), "utf8")).includes("csrf-secret"), "no token in the log")

    // ACC-66: wake off; the routed chat is never called and the pane gets the v0.2.3 paste.
    await rm(join(fake, "fail"))
    await ttt(home, "daemon", "stop")
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 1, notifyCooldownSeconds: 0, wake: { enabled: false }, tmux: PACING }))
    store = await start(home, incarnation)
    const calls = await readFile(join(fake, "calls"), "utf8")
    await notified(await postTo(ALICE))
    assert.equal(await readFile(join(fake, "calls"), "utf8"), calls)
    assert.equal((await screenOf(socket, a)).match(/ttt: 1 new from Bob/g)?.length, 6, "five refusals and the wake-off send pasted")

    // ACC-73: independent batch delay & per-ID cooldown across same-named sessions, zero cooldown, urgent bypass, rebind and restart.
    await writeFile(join(home, "config.json"), JSON.stringify({ notifySeconds: 2, notifyOverrides: { Alice: 1 }, notifyCooldownSeconds: 4, notifyCooldownOverrides: { Alice: 4, Bob: 0 }, tmux: PACING }))
    const s2 = randomUUID(), alice2 = { sessionId: s2, teammateId: randomUUID() }, reg = join(fake, "service.json")
    db.prepare("insert into sessions (id,name,name_key,created_at) values (?,'S2','s2',?)").run(s2, AT)
    db.prepare("insert into teammates (id,session_id,name,name_key,origin,created_at) values (?,?,'Alice','alice','native',?)").run(alice2.teammateId, s2, AT)
    db.exec("update runtime_bindings set active=0 where kind<>'tmux'")
    for (const [id, c] of [[ALICE.teammateId, "c1"], [alice2.teammateId, "c2"], [BOB.teammateId, "cb"]] as const) bind(db, id, "opencode", c, { registration: reg })
    answer = 200
    store = { incarnation, configRevision: status(await ttt(home, "daemon", "restart")).configRevision }
    const hit = async(c: string, d = "queue", after = 0): Promise<number> => {
      for (const end = Date.now() + 12_000; Date.now() < end;) {
        const p = requests.find((r) => r.method === undefined && r.url === `/api/session/${c}/synthetic` && r.body.delivery === d && r.at > after)
        if (p) return p.at; await sleep(50)
      }
      throw new Error(`no ${d} for ${c}`)
    }
    await post(home, store, {}, BOB, ALICE); const tA1 = await hit("c1"), follow = await post(home, store, {}, BOB, ALICE)
    assert.equal((db.prepare("select state from receipts where message_id=?").get(follow) as { state: string }).state, "unread")
    const tSent = Date.now(); await Promise.all([post(home, store, {}, BOB, alice2), post(home, store, {}, ALICE, BOB)])
    assert.ok(await hit("c2") - tSent < 2500, "second Alice has an independent clock")
    const tUrg = Date.now(); await post(home, store, { priority: "urgent" }, BOB, ALICE)
    assert.ok(await hit("c1", "steer") - tUrg < 1500, "urgent bypasses cooldown without resetting it")
    chat("opencode", "c1b", { registration: reg }); const tA2 = await hit("c1b")
    assert.ok(tA2 - tA1 >= 3500 && tA2 - tUrg < 3500, "rebind preserves recipient-ID cooldown without urgent reset")
    const tB1 = await hit("cb"), tB2 = Date.now(); await post(home, store, {}, ALICE, BOB); const dtB2 = await hit("cb", "queue", tB1) - tB2
    assert.ok(dtB2 >= 1500 && dtB2 < 3200, "Bob zero cooldown still waits for batch delay")
    store = { incarnation, configRevision: status(await ttt(home, "daemon", "restart")).configRevision }
    held.hold = "POST"; const tR = Date.now(); await post(home, store, {}, BOB, ALICE); const releaseRep = await waitHeld()
    assert.ok(Date.now() - tR < 2500, "restart clears cooldown")
    chat("opencode", "c1c", { registration: reg }); const tRel = Date.now(); releaseRep()
    assert.ok(await hit("c1c", "queue", tRel) - tRel >= 3500, "accepted POST before binding replacement still starts cooldown")
    db.close()
  } finally {
    process.env["PATH"] = path
    service.close()
    await dispose(home)
  }
}, 120_000)

/**
 * Durable registration and verified tmux seats: ACC-21, ACC-22 DB/stamp orders and the ACC-12/13/15
 * portions owned by TASK-19. Every identity is created through a registration claim; no seeded IDs
 * stand in for a product path.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { DEFAULT_TMUX_OPTIONS, Tmux, createRunner } from "@ttt/tmux"
import { IdentityOperations, MailboxOperations, MessagePriority, OperationError, canonicalJson, openReader, openWriter } from "@ttt/board"
import type { ActorRef, BoardDatabase, RegistrationClaimV1, RegistrationV1, RequestV1 } from "@ttt/board"
import { sql } from "drizzle-orm"
import type { LivePane } from "@ttt/tmux"
import { DaemonConnection } from "../src/client/connection.ts"
import { executeWithAbsenceProof } from "../src/client/identity.ts"
import { codexControlServer, dispose, seededHome, status, tempHome, ttt, tttEnv, tttIn } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const CONFIG = "a".repeat(64)
const SERVERS: string[] = []
const DATABASES: BoardDatabase[] = []
const HOMES: string[] = []

afterAll(async() => {
  for (const db of DATABASES) db.close()
  for (const socket of SERVERS) await raw(socket, "kill-server").catch(() => undefined)
  for (const home of HOMES) await rm(home, { recursive: true, force: true })
})

async function raw(socket: string, ...args: string[]): Promise<string> {
  return (await exec("tmux", ["-L", socket, ...args])).stdout
}

/** A private server on its own socket. `windows` lists extra windows in the first session. */
async function server(name: string, extraSessions: string[] = [], windows: string[] = []): Promise<{ socket: string; tmux: Tmux }> {
  const socket = `ttt-id-${process.pid}-${name}`
  SERVERS.push(socket)
  await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
  for (const window of windows) await raw(socket, "new-window", "-d", "-t", "A:", "-n", window, "sh")
  for (const session of extraSessions) await raw(socket, "new-session", "-d", "-s", session, "-n", session, "sh")
  return { socket, tmux: new Tmux({ ...DEFAULT_TMUX_OPTIONS, inputSettleMs: 0, postPasteMs: 0, enterPresses: 1, postSendMs: 0 }, createRunner({ socket })) }
}

async function paneOf(socket: string, target: string): Promise<string> {
  return (await raw(socket, "display-message", "-p", "-t", target, "#{pane_id}")).trim()
}

async function database(): Promise<{ db: BoardDatabase; ops: MailboxOperations; identity: IdentityOperations }> {
  const home = await mkdtemp(join(tmpdir(), "ttt-id-"))
  HOMES.push(home)
  const db = openWriter(join(home, "ttt.db"))
  DATABASES.push(db)
  return { db, ops: new MailboxOperations(db, { configRevision: CONFIG }), identity: new IdentityOperations(db) }
}

/** Exact claim from one verified seat; the label arguments are desired names, never identity proof. */
async function claim(tmux: Tmux, pane: string, session: string, teammate: string): Promise<RegistrationClaimV1> {
  const evidence = await tmux.identity.evidence(pane)
  return { session, teammate, evidence: { version: 1, server: evidence.server, session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane } }
}

function placeholders(targets = 0): { actor: ActorRef; targets: ActorRef[] } {
  const ref = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })
  return { actor: ref(), targets: Array.from({ length: targets }, ref) }
}

type Built = { incarnation: string; registration?: RegistrationV1; configRevision?: string; body?: string; targets?: number }
/** Claimed send/read requests with placeholder refs; the registration claim supplies the real identities. */
function build(op: "send" | "read", input: Built): RequestV1 & { registration?: RegistrationV1 } {
  const ids = placeholders(input.targets ?? 0)
  const request = { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: input.incarnation, configRevision: input.configRevision ?? CONFIG,
    caller: { mode: "explicit" }, op, input: op === "read" ? { actor: ids.actor, max: 10, latest: false, only: null, audit: null }
      : { actor: ids.actor, targets: ids.targets, body: input.body ?? "hello", priority: MessagePriority.Normal, replyExpected: false,
        replaceKey: null, ttlSeconds: null, subject: null, audit: { session: "A", window: "A" } } } as RequestV1
  return input.registration === undefined ? request : { ...request, registration: input.registration }
}
const send = (input: Built) => build("send", input) as Extract<RequestV1, { op: "send" }> & { registration?: RegistrationV1 }
const read = (input: Built) => build("read", input)

function tally(db: BoardDatabase, table: string): number {
  return db.read((tx) => tx.get<{ n: number }>(sql.raw(`select count(*) as n from ${table}`))?.n ?? 0)
}

function counts(db: BoardDatabase): { sessions: number; teammates: number; bindings: number; sessionBindings: number; messages: number } {
  return { sessions: tally(db, "sessions"), teammates: tally(db, "teammates"), bindings: tally(db, "runtime_bindings"),
    sessionBindings: tally(db, "tmux_session_bindings"), messages: tally(db, "messages") }
}

function names(db: BoardDatabase): { teammates: string[]; sessions: string[] } {
  const list = (table: string): string[] => db.read((tx) => tx.all<{ name: string }>(sql.raw(`select name from ${table} order by name`)).map((row) => row.name))
  return { teammates: list("teammates"), sessions: list("sessions") }
}

/** IDENTITY_UNCERTAIN carrying the stale server generation the client must prove absent. */
const uncertain = (server: unknown) => (error: unknown): boolean => {
  assert.ok(error instanceof OperationError)
  assert.deepEqual([error.code, error.detail], ["IDENTITY_UNCERTAIN", server])
  return true
}

test("a first send registers the caller and a discovered target in one commit", async() => {
  const { socket, tmux } = await server("discover")
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const b = (await raw(socket, "split-window", "-d", "-t", "A:A", "-P", "-F", "#{pane_id}", "sh")).trim()
  const registration: RegistrationV1 = { actor: await claim(tmux, a, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, b, "A", "B") }] }
  const reply = ops.execute(send({ incarnation: db.incarnation, registration, targets: 1 }))
  assert.equal(reply.outcome, "committed")
  assert.ok(reply.resolved)
  assert.equal(counts(db).teammates, 2)
  assert.equal(counts(db).sessions, 1)
  assert.equal(counts(db).bindings, 2)
  assert.equal(counts(db).messages, 1)
  const target = db.read((tx) => tx.get<{ id: string }>(sql`select id from teammates where name = 'B'`))
  assert.equal(reply.resolved.targets[0]?.teammateId, target?.id)
  // The target's own first call reuses that identity instead of allocating another.
  const again = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, b, "A", "B"), targets: [] } }))
  assert.equal(again.resolved?.actor.teammateId, target?.id)
  assert.equal(counts(db).teammates, 2)
})

test("a first reply and a first broadcast register their caller in the same commit", async() => {
  const { socket, tmux } = await server("first-route")
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const b = (await raw(socket, "split-window", "-d", "-t", "A:A", "-P", "-F", "#{pane_id}", "sh")).trim()
  const c = (await raw(socket, "split-window", "-d", "-t", "A:A", "-P", "-F", "#{pane_id}", "sh")).trim()
  const root = ops.execute(send({ incarnation: db.incarnation, targets: 1,
    registration: { actor: await claim(tmux, a, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, b, "A", "B") }] } }))
  assert.ok(root.resolved)
  const aRef = root.resolved.actor
  const bRef = root.resolved.targets[0]!
  const rootView = (root.result as { data: { message: { messageId: string; threadId: string } } }).data.message
  const common = () => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: CONFIG, caller: { mode: "explicit" } }) as const
  const message = { body: "route", priority: MessagePriority.Normal, replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null }

  const reply = ops.execute({ ...common(), op: "reply", input: { ...message, actor: placeholders().actor, targets: [aRef], inReplyTo: rootView.messageId, audience: "sender" },
    registration: { actor: await claim(tmux, b, "A", "B"), targets: [] } })
  assert.equal(reply.resolved?.actor.teammateId, bRef.teammateId)
  const replyView = (reply.result as { data: { message: { kind: string; threadId: string } } }).data.message
  assert.deepEqual([replyView.kind, replyView.threadId], ["reply", rootView.threadId])
  assert.equal(counts(db).teammates, 2)

  const broadcast = ops.execute({ ...common(), op: "broadcast", input: { ...message, actor: placeholders().actor, targets: [aRef, bRef], subject: null, audience: "explicit" },
    registration: { actor: await claim(tmux, c, "A", "C"), targets: [] } })
  const cId = db.read((tx) => tx.get<{ id: string }>(sql`select id from teammates where name = 'C'`))?.id
  assert.equal(broadcast.resolved?.actor.teammateId, cId)
  assert.equal((broadcast.result as { data: { message: { kind: string } } }).data.message.kind, "broadcast")
  assert.equal(counts(db).teammates, 3)
})

test("a rejected send leaves no session, teammate, binding or message", async() => {
  const { socket, tmux } = await server("reject")
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const registration: RegistrationV1 = { actor: await claim(tmux, a, "A", "A"), targets: [] }
  const unknown = placeholders(1)
  const base = send({ incarnation: db.incarnation, registration, targets: 1 })
  const request = { ...base, input: { ...base.input, actor: unknown.actor, targets: unknown.targets } }
  assert.throws(() => ops.execute(request), (error: unknown) => (error as OperationError).code === "UNKNOWN_TARGET")
  assert.deepEqual(counts(db), { sessions: 0, teammates: 0, bindings: 0, sessionBindings: 0, messages: 0 })
  // A syntactically invalid body is refused before any transaction.
  assert.throws(() => ops.execute(send({ incarnation: db.incarnation, registration, targets: 1, body: " " })))
  assert.deepEqual(counts(db), { sessions: 0, teammates: 0, bindings: 0, sessionBindings: 0, messages: 0 })
  // A refused operation never reaches the post-commit stamp step.
  assert.equal((await raw(socket, "show-options", "-pqv", "-t", a, "@ttt_agent")).trim(), "")
})

test("eight first calls from one pane converge on one immutable identity", async() => {
  const { socket, tmux } = await server("converge")
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const actor = await claim(tmux, a, "A", "MAIN")
  const resolved = Array.from({ length: 8 }, () => ops.execute(read({ incarnation: db.incarnation, registration: { actor, targets: [] } })).resolved?.actor)
  assert.equal(new Set(resolved.map((ref) => ref?.teammateId)).size, 1)
  assert.equal(new Set(resolved.map((ref) => ref?.sessionId)).size, 1)
  assert.equal(counts(db).teammates, 1)
  assert.equal(counts(db).bindings, 1)
})

test("same-name claims in one session allocate suffixes case-insensitively", async() => {
  const { socket, tmux } = await server("suffix", [], ["X"])
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const first = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, a, "A", "REVIEWER"), targets: [] } }))
  const second = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, x, "A", "reviewer"), targets: [] } }))
  assert.notEqual(first.resolved?.actor.teammateId, second.resolved?.actor.teammateId)
  const allocated = names(db).teammates
  assert.deepEqual(allocated.filter((name) => name.toLowerCase().startsWith("reviewer")), ["REVIEWER", "reviewer-1"])
  // A repeat from the second pane resolves by evidence, not by label.
  const repeat = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, x, "A", "other"), targets: [] } }))
  assert.equal(repeat.resolved?.actor.teammateId, second.resolved?.actor.teammateId)
  assert.equal(counts(db).teammates, 2)
})

test("a closed pane frees its name: the next pane claiming it with a live list reuses the teammate and mail", async() => {
  const { socket, tmux } = await server("closed", [], ["X"])
  const { db, ops } = await database()
  const register = async(pane: string, name: string, live?: string[]) => {
    const actor = { ...await claim(tmux, pane, "A", name), ...(live === undefined ? {} : { live }) }
    return ops.execute(read({ incarnation: db.incarnation, registration: { actor, targets: [] } })).resolved?.actor.teammateId
  }
  const panes = async() => (await raw(socket, "list-panes", "-a", "-F", "#{pane_id}")).trim().split("\n")
  const planner = await register(await paneOf(socket, "A:X"), "PLANNER")
  await raw(socket, "kill-pane", "-t", "A:X")
  await raw(socket, "new-window", "-d", "-t", "A:", "-n", "Y", "sh")
  const y = await paneOf(socket, "A:Y")
  await assert.rejects(register(y, "PLANNER", []), /live pane list/)
  assert.equal(await register(y, "PLANNER", await panes()), planner, "same ID, no PLANNER-1")
  assert.deepEqual([names(db).teammates, counts(db).bindings], [["PLANNER"], 2])
})

test("rename keeps IDs and replay while a durable name collision is refused", async() => {
  const { socket, tmux } = await server("rename", [], ["X"])
  const { db, ops } = await database()
  const a = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const original = send({ incarnation: db.incarnation, registration: {
    actor: await claim(tmux, a, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, x, "A", "X") }],
  }, targets: 1 })
  const first = ops.execute(original)
  const sessionId = first.resolved?.actor.sessionId
  assert.ok(sessionId)
  await raw(socket, "rename-session", "-t", "A", "C")
  // The same claimed request replays under the old label: the verified descriptor is the identity.
  assert.equal(ops.execute(original).outcome, "replay")
  const renamed = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, a, "C", "A"), targets: [] } }))
  assert.equal(renamed.resolved?.actor.sessionId, sessionId)
  assert.deepEqual(names(db).sessions, ["C"])
  await raw(socket, "rename-session", "-t", "C", "c")
  const cased = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, a, "c", "A"), targets: [] } }))
  assert.equal(cased.resolved?.actor.sessionId, sessionId)
  const display = db.read((tx) => tx.get<{ name: string }>(sql`select name from sessions`)?.name)
  assert.equal(display, "c")
  // Another durable session holds B; renaming this verified session to B is refused without a write.
  await raw(socket, "new-session", "-d", "-s", "B", "-n", "B", "sh")
  const b = await paneOf(socket, "B:B")
  ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, b, "B", "B"), targets: [] } }))
  const conflict = { actor: await claim(tmux, a, "B", "A"), targets: [] }
  assert.throws(() => ops.execute(read({ incarnation: db.incarnation, registration: conflict })),
    (error: unknown) => (error as OperationError).code === "SESSION_CONFLICT")
  // A fresh tmux A after the rename is a new durable session; C keeps its teammate and mail.
  await raw(socket, "new-session", "-d", "-s", "A", "-n", "A", "sh")
  const fresh = await paneOf(socket, "A:A")
  const created = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, fresh, "A", "A"), targets: [] } }))
  assert.ok(created.resolved)
  assert.notEqual(created.resolved.actor.sessionId, sessionId)
  assert.deepEqual(names(db).sessions, ["A", "B", "c"])
  assert.equal(counts(db).messages, 1)
})

test("a server restart with socket reuse is uncertainty, not vacancy", async() => {
  const { socket, tmux } = await server("restart", [], ["X"])
  const { db, ops } = await database()
  const pane = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const first = ops.execute(send({ incarnation: db.incarnation, registration: {
    actor: await claim(tmux, pane, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, x, "A", "X") }],
  }, targets: 1 }))
  const actor = first.resolved?.actor
  assert.ok(actor)
  const before = counts(db)
  // respawn-pane keeps the verified pane object: the same seat reconnects without a new binding.
  await raw(socket, "respawn-pane", "-k", "-t", pane, "sh")
  const respawned = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, pane, "A", "A"), targets: [] } }))
  assert.equal(respawned.resolved?.actor.teammateId, actor.teammateId)
  assert.deepEqual(counts(db), before)
  const old = (await tmux.identity.evidence(pane)).server
  await raw(socket, "kill-server")
  await sleep(100)
  await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
  const restarted = await paneOf(socket, "A:A")
  const stale = { actor: await claim(tmux, restarted, "A", "A"), targets: [] }
  assert.throws(() => ops.execute(read({ incarnation: db.incarnation, registration: stale })), uncertain(old), "a reused same-boot generation stays uncertain")
  assert.equal(await tmux.inventory.serverAbsent(old), true, "the old process is gone")
  assert.deepEqual(counts(db), before)
  const proof = { ...stale, actor: { ...stale.actor, absence: old } }
  const rebound = ops.execute(read({ incarnation: db.incarnation, registration: proof }))
  assert.equal(rebound.resolved?.actor.teammateId, actor.teammateId)
  assert.equal(counts(db).bindings, before.bindings + 1)
  assert.equal(before.messages, 1)
})

test("a live same-boot server cannot be displaced by an absence claim", async() => {
  const one = await server("live", [], [])
  const two = await server("rival", [], [])
  const { db, ops } = await database()
  ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(one.tmux, await paneOf(one.socket, "A:A"), "A", "A"), targets: [] } }))
  const live = (await one.tmux.identity.evidence(await paneOf(one.socket, "A:A"))).server
  const rival = { actor: await claim(two.tmux, await paneOf(two.socket, "A:A"), "A", "A"), targets: [] }
  assert.throws(() => ops.execute(read({ incarnation: db.incarnation, registration: rival })), uncertain(live), "a live same-boot server is not displaced")
  assert.equal(await two.tmux.inventory.serverAbsent(live), false, "a live process is not absence")
})

test("a different boot ID is verified absence and reconnects the same session", async() => {
  const { socket, tmux } = await server("reboot", [], ["X"])
  const { db, ops, identity } = await database()
  const a = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const originalX = await claim(tmux, x, "A", "X")
  const first = ops.execute(send({ incarnation: db.incarnation, registration: {
    actor: await claim(tmux, a, "A", "A"), targets: [{ position: 0, claim: originalX }],
  }, targets: 1 }))
  const oldX = first.resolved?.targets[0]
  assert.ok(oldX)
  const before = counts(db)
  const fake = "00000000-0000-4000-8000-000000000000"
  const staleClaim = { ...originalX, evidence: { ...originalX.evidence, server: { ...originalX.evidence.server, bootId: fake } } }
  db.write((tx) => {
    const boot = originalX.evidence.server.bootId
    tx.run(sql`update tmux_session_bindings set descriptor = replace(descriptor, ${boot}, ${fake})`)
    tx.run(sql`update runtime_bindings set descriptor = replace(descriptor, ${boot}, ${fake})`)
    return { value: undefined, changed: false }
  })
  assert.notEqual(identity.resolve(staleClaim), null, "the stale binding still matches its own evidence")
  const reply = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, x, "A", "X"), targets: [] } }))
  assert.ok(reply.resolved)
  assert.equal(reply.resolved.actor.teammateId, oldX.teammateId)
  assert.equal(identity.resolve(staleClaim), null, "the rebooted-away binding is inactive")
  assert.equal(counts(db).sessions, before.sessions)
  assert.equal(counts(db).teammates, before.teammates)
  assert.equal(counts(db).bindings, before.bindings + 1, "only the reconnecting seat adds a binding")
  assert.equal(counts(db).sessionBindings, before.sessionBindings + 1)
  if (reply.result.op !== "read") throw new Error("expected a read result")
  assert.equal(reply.result.data.items.length, before.messages, "queued mail stays reachable")
})

test("moving a pane never transfers its mailbox to the new session", async() => {
  const { socket, tmux } = await server("move", ["B"], ["X"])
  const { db, ops, identity } = await database()
  const a = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const target = ops.execute(send({ incarnation: db.incarnation, registration: { actor: await claim(tmux, a, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, x, "A", "X") }] }, targets: 1 }))
  const oldX = target.resolved?.targets[0]
  assert.ok(oldX)
  await raw(socket, "join-pane", "-s", x, "-t", "B:B")
  const moved = await claim(tmux, x, "B", "X")
  assert.equal(identity.resolve(moved), null, "old membership must not validate")
  const fresh = ops.execute(read({ incarnation: db.incarnation, registration: { actor: moved, targets: [] } }))
  assert.ok(fresh.resolved)
  assert.notEqual(fresh.resolved.actor.sessionId, oldX.sessionId)
  assert.notEqual(fresh.resolved.actor.teammateId, oldX.teammateId)
  assert.equal(tally(db, "messages"), 1, "the old mailbox keeps its mail")
  assert.equal(counts(db).teammates, 3)
  // A window linked into two sessions is refused before any registration write.
  await raw(socket, "link-window", "-s", "B:0", "-t", "A:")
  await assert.rejects(tmux.identity.evidence(x), /linked into several tmux sessions/)
  assert.equal(counts(db).teammates, 3)
})

test("a committed send survives a stamp failure and retries as replay", async() => {
  const { socket, tmux } = await server("stamp", [], ["X"])
  const { db, ops } = await database()
  const pane = await paneOf(socket, "A:A")
  const x = await paneOf(socket, "A:X")
  const request = send({ incarnation: db.incarnation, registration: {
    actor: await claim(tmux, pane, "A", "A"), targets: [{ position: 0, claim: await claim(tmux, x, "A", "X") }],
  }, targets: 1 })
  const first = ops.execute(request)
  assert.equal(first.outcome, "committed")
  const live = await tmux.inventory.listAllPanes()
  const failing = new Tmux({ ...DEFAULT_TMUX_OPTIONS }, async() => { throw new Error("stamp write failed") })
  await assert.rejects(failing.panes.stamp(pane, live, { agent: "A" }), /stamp write failed/)
  // The message and identity are committed; a retry reuses them and never sends again.
  assert.equal(counts(db).messages, 1)
  const retried = ops.execute(request)
  assert.equal(retried.outcome, "replay")
  assert.equal(retried.resolved?.actor.teammateId, first.resolved?.actor.teammateId)
  assert.equal(counts(db).messages, 1)
  // Repair only the seat.
  await tmux.panes.stamp(pane, live, { agent: "A" })
  assert.equal((await raw(socket, "show-options", "-pqv", "-t", pane, "@ttt_agent")).trim(), "A")
})

test("stamp cleanup never clears another session's matching name", async() => {
  const calls: string[][] = []
  const { Options, Panes } = await import("@ttt/tmux")
  const run = async(args: string[]): Promise<string> => { calls.push(args); return "" }
  const panes = new Panes(run, new Options(run))
  const live: LivePane[] = [
    { session: "A", window: "A", windowId: "@1", pane: "%1", index: 0, pid: 1, agent: undefined },
    { session: "A", window: "A", windowId: "@1", pane: "%2", index: 1, pid: 2, agent: "SAME" },
    { session: "B", window: "B", windowId: "@2", pane: "%3", index: 0, pid: 3, agent: "SAME" },
  ]
  await panes.stamp("%1", live, { agent: "SAME" })
  const writes = calls.map((args) => args.join(" ")).sort()
  assert.ok(writes.includes("set-option -p -t %1 @ttt_agent SAME"))
  assert.ok(writes.includes("set-option -p -t %2 -u @ttt_agent"))
  assert.equal(writes.some((write) => write.includes("%3")), false, "session B keeps its own teammate")
})

test("the client retries once with a verified absence proof over the daemon wire", async() => {
  const { home, incarnation } = await seededHome()
  const started = status(await ttt(home, "daemon", "start"))
  assert.ok("application" in started && started.application.kind === "ready" && started.application.incarnation)
  const { socket, tmux } = await server("wire-absence")
  const pane = await paneOf(socket, "A:A")
  const client = await DaemonConnection.open(home)
  try {
    const old = (await tmux.identity.evidence(pane)).server
    const registered = await client.call({ type: "execute", request: read({ incarnation: started.application.incarnation ?? incarnation,
      configRevision: started.configRevision, registration: { actor: await claim(tmux, pane, "A", "WIRE"), targets: [] } }) })
    assert.equal(registered.kind, "result")
    await raw(socket, "kill-server")
    await sleep(100)
    await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
    const request = read({ incarnation: started.application.incarnation ?? incarnation, configRevision: started.configRevision,
      registration: { actor: await claim(tmux, await paneOf(socket, "A:A"), "A", "WIRE"), targets: [] } })
    const retried = await executeWithAbsenceProof({ connection: client, request, sink: () => undefined,
      verifyAbsent: (server) => tmux.inventory.serverAbsent(server) })
    assert.equal(retried.kind, "result")
    assert.equal(retried.outcome, "committed")
    assert.equal(await tmux.inventory.serverAbsent(old), true)
    // The daemon wire returns the same resolved identities on commit and replay.
    const replay = await client.call({ type: "execute", request })
    assert.ok(replay.kind === "result")
    assert.deepEqual([replay.outcome, replay.result], ["replay", retried.result], "the resolved actor and result replay exactly")
  } finally {
    client.close()
    await dispose(home)
  }
})

test("ACC-41 whoami twice binds an unbound pane once and writes no message, cancel or receipt", async() => {
  const { home } = await seededHome()
  const { socket } = await server("whoami")
  const pane = await paneOf(socket, "A:A")
  const env = { TMUX: `${(await raw(socket, "display-message", "-p", "#{socket_path}")).trim()},0,0`, TMUX_PANE: pane }
  try {
    const runs = [await tttEnv(home, env, "whoami"), await tttEnv(home, env, "whoami")]
    assert.deepEqual(runs.map((run) => [run.code, run.stdout.includes("registered now as A")]), [[0, true], [0, false]], runs.map((run) => run.stderr).join())
    const db = openReader(join(home, "ttt.sqlite"))
    const rows = Object.fromEntries(["runtime_bindings", "messages", "receipts", "operation_results"].map((table) => [table, tally(db, table)]))
    db.close()
    assert.deepEqual(rows, { runtime_bindings: 1, messages: 0, receipts: 0, operation_results: 0 })
    assert.equal((await raw(socket, "show-options", "-pqv", "-t", pane, "@ttt_agent")).trim(), "A")
  } finally { await dispose(home) }
})

/** A Claude chat with no tmux and no other chat ID. */
const claudeChat = (claude: string): NodeJS.ProcessEnv => ({ TMUX: "", TMUX_PANE: "", CODEX_THREAD_ID: "", OPENCODE_SESSION_ID: "", TTT_CHAT: "", CLAUDE_CODE_SESSION_ID: claude })

test("T4 leave stores a handoff the next join prints once; a chat from another boot is taken, a pre-8 one never; SessionEnd keeps the pane; T9 send owner", async() => {
  const home = await tempHome()
  const { socket } = await server("leave")
  const pane = await paneOf(socket, "A:A")
  const path = (await raw(socket, "display-message", "-p", "#{socket_path}")).trim()
  const chat = claudeChat
  const run = async(env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> => { const done = await tttEnv(home, env, ...args); assert.equal(done.code, 0, done.stderr); return done.stdout }
  const active = (): unknown => { const db = openReader(join(home, "ttt.sqlite")); try {
    return db.read((tx) => tx.all(sql`select kind, descriptor from runtime_bindings where active = 1 order by kind, descriptor`)).map((row) => `${String(row["kind"])}:${row["kind"] === "tmux" ? "pane" : String(row["descriptor"])}`)
  } finally { db.close() } }
  const boot = (chatId: string, value: string | null): void => { const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.prepare("update runtime_bindings set boot_id = ? where descriptor = ?").run(value, chatId); db.close() }
  const stamp = async(): Promise<string> => (await raw(socket, "show-options", "-pqv", "-t", pane, "@ttt_agent")).trim()
  try {
    await run({ ...chat("c1"), TMUX: `${path},0,0`, TMUX_PANE: pane }, "join", "--name", "Lee", "--replace")
    // SessionEnd: only the chat binding ends.
    const end = execFile(process.execPath, [new URL("../src/ttt.ts", import.meta.url).pathname, "hook", "claude", "--end"], { env: { ...process.env, TTT_HOME: home } })
    end.stdin!.end(JSON.stringify({ session_id: "c1" }))
    await new Promise((done) => end.once("exit", done))
    assert.deepEqual([active(), await stamp()], [["tmux:pane"], "Lee"])
    await run(chat("c1"), "join", "A", "--name", "Lee")
    const note = join(home, "handoff.md")
    const missing = await tttEnv(home, chat("c1"), "leave", "--handoff", join(home, "none.md"))
    assert.deepEqual([missing.code, missing.stderr], [2, `ttt: handoff file not found: ${join(home, "none.md")}\n`])
    await writeFile(note, "notes")
    assert.equal(await run(chat("c1"), "leave", "--handoff", note), `left A:Lee (handoff ${note})\n`)
    assert.deepEqual([active(), await stamp()], [[], ""])
    assert.equal(await run(chat("c2"), "join", "A", "--name", "Lee"), `joined as A:Lee\nhandoff: ${note}\n`)
    assert.equal(await run(chat("c2"), "join", "A", "--name", "Lee"), "already joined as A:Lee\n")
    const held = await tttEnv(home, chat("c3"), "join", "A", "--name", "Lee")
    assert.deepEqual([held.code, held.stderr], [1, "ttt: A:Lee is held by a claude chat; if closed: ttt join A --name Lee --replace\n"])
    boot("c2", "an-earlier-boot")
    assert.equal(await run(chat("c3"), "join", "A", "--name", "Lee"), "joined as A:Lee\n")
    const displaced = await tttEnv(home, chat("c2"), "whoami")
    assert.deepEqual([displaced.code, displaced.stderr], [2, "ttt: this claude chat has not joined a teammate; run ttt join --name NAME\n"])
    boot("c3", null)
    assert.equal((await tttEnv(home, chat("c4"), "join", "A", "--name", "Lee")).code, 1, "a holder without a boot ID is never taken")
    // T9: send owner runs notify-send (a fake first on PATH) and stores nothing; owner is reserved.
    const bin = join(home, "bin")
    await mkdir(bin)
    await writeFile(join(bin, "notify-send"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n--\\n' "$a"; done > "${join(home, "argv")}"\n`, { mode: 0o755 })
    const owner = { ...chat("c3"), PATH: `${bin}:${process.env["PATH"] ?? ""}` }
    assert.equal(await run(owner, "send", "Owner", "--subject", "Q", "--level", "URGENT", "--file", note, "--", `a<b & ${"x".repeat(200)}`), "notified owner\n")
    const argv = (await readFile(join(home, "argv"), "utf8")).split("\n--\n")
    assert.deepEqual(argv.slice(0, 5), ["--app-name=ttt", "--expire-time=0", "--urgency=critical", "--", "A:Lee: Q"])
    assert.match(argv[5]!, new RegExp(`^\\d\\d:\\d\\d\nCheck: ${note}\na&lt;b &amp; x{194}\\.\\.\\.$`))
    const misuse = await Promise.all([["send", "owner", "Lee", "--", "x"], ["send", "Lee", "--level", "INFO", "--", "x"], ["teammate", "rename", "OWNER"]].map((args) => tttEnv(home, owner, ...args)))
    assert.deepEqual(misuse.map((done) => done.code), [2, 2, 2], misuse.map((done) => done.stderr).join(""))
    assert.equal((await tttEnv(home, { ...owner, PATH: bin.replace("bin", "none") }, "send", "owner", "--", "x")).code, 1)
  } finally { await dispose(home) }
})

test("ACC-48/51 a chat ID decides the caller; join refuses a held name without --replace and keeps the pane", async() => {
  const home = await tempHome()
  const { socket } = await server("join")
  const pane = await paneOf(socket, "A:A")
  const path = (await raw(socket, "display-message", "-p", "#{socket_path}")).trim()
  const chat = claudeChat
  const inPane = (claude: string): NodeJS.ProcessEnv => ({ ...chat(claude), TMUX: `${path},0,0`, TMUX_PANE: pane })
  const rows = (): unknown => { const db = openReader(join(home, "ttt.sqlite")); try { return db.read((tx) => [
    tx.all(sql`select s.name as session, t.name, t.origin from teammates t join sessions s on s.id = t.session_id order by s.name, t.name`),
    tx.all(sql`select t.name, b.kind, b.descriptor, b.active from runtime_bindings b join teammates t on t.id = b.teammate_id where b.kind <> 'tmux' order by b.created_at, b.active`),
  ]) } finally { db.close() } }
  const run = async(env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> => { const done = await tttEnv(home, env, ...args); assert.equal(done.code, 0, done.stderr); return done.stdout }
  const refused = async(code: number, pattern: RegExp, env: NodeJS.ProcessEnv, ...args: string[]): Promise<void> => {
    const done = await tttEnv(home, env, ...args)
    assert.deepEqual([done.code, pattern.test(done.stderr)], [code, true], done.stderr)
  }
  try {
    await refused(2, /this claude chat has not joined a teammate; run ttt join/, inPane("s1"), "whoami")
    assert.match(await run(chat("s1"), "join", "Demo", "--name", "Ann"), /^joined as Demo:Ann\n$/)
    const first = rows()
    assert.deepEqual(first, [[{ session: "Demo", name: "Ann", origin: "native" }], [{ name: "Ann", kind: "claude", descriptor: "s1", active: 1 }]])
    for (const args of [["Demo", "--name", "Ann"], []]) assert.match(await run(chat("s1"), "join", ...args), /^already joined as Demo:Ann/)
    assert.deepEqual(rows(), first)
    // No silent theft: chat s2 needs --replace; s1's binding then stays as an inactive row.
    await refused(1, /Demo:Ann is held by a claude chat; if closed: ttt join Demo --name Ann --replace/, chat("s2"), "join", "Demo", "--name", "Ann")
    await run(chat("s2"), "join", "Demo", "--name", "Ann", "--replace")
    assert.deepEqual(rows(), [first[0], [{ name: "Ann", kind: "claude", descriptor: "s1", active: 0 }, { name: "Ann", kind: "claude", descriptor: "s2", active: 1 }]])
    await refused(1, /IDENTITY_CONFLICT/, chat("s2"), "join", "Demo", "--name", "Bob")
    // No process ancestry: a chat joined in Demo never crosses into the TMUX_PANE session A without the argument,
    // a new chat without TMUX_PANE must name its session, and a joined one stays in its own.
    await refused(2, /joined in Demo but TMUX_PANE %\d+ is in A/, inPane("s2"), "join", "--name", "Ann", "--replace")
    // T1: with no argument, pane or join, the project names the session: a worktree joins its main checkout's
    // folder (odd characters become -), and a folder with no letter or digit gets a stable dir- hash.
    const main = join(home, "my repo.x")
    await mkdir(join(home, "..."))
    await exec("git", ["init", "-q", main])
    await exec("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"])
    await exec("git", ["-C", main, "worktree", "add", "-q", join(home, "wt")])
    const joinIn = async(cwd: string, claude: string): Promise<string> => {
      const done = await tttIn(cwd, home, chat(claude), "join", "--name", "Zoe")
      assert.equal(done.code, 0, done.stderr)
      return done.stdout
    }
    assert.equal(await joinIn(join(home, "wt"), "s9"), "joined as my-repo-x:Zoe\n")
    assert.match(await joinIn(join(home, "..."), "s10"), /^joined as dir-[0-9a-f]{8}:Zoe\n$/)
    await exec("git", ["-C", main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", join(home, "wt"), "sub"])
    assert.equal(await joinIn(join(main, "sub"), "s11"), "joined as sub:Zoe\n")
    assert.match(await run(chat("s2"), "join", "--name", "Ann", "--replace"), /^already joined as Demo:Ann\n$/)
    // Inside the pane: no chat ID is pane A; chat s3 joins the pane's session under its own default name, and
    // joining the pane teammate itself keeps the pane binding (one pane plus one chat).
    assert.match(await run(inPane(""), "whoami"), /name: A/)
    // TMUX_PANE beats the project (this checkout).
    assert.match(await run(inPane("s3"), "join"), /^joined as A:claude-s3\n$/)
    await run(inPane("s4"), "join", "--name", "A")
    assert.match(await run(inPane(""), "whoami"), /name: A/)
    assert.match(await run(chat("s4"), "whoami"), /session: A\nname: A/)
    // TASK-50: a rename from the joined chat follows the pane teammate's live pane (window and stamp).
    assert.match(await run(inPane("s4"), "teammate", "rename", "Ay"), /renamed A to Ay/)
    assert.equal((await raw(socket, "display-message", "-p", "-t", pane, "#{window_name} #{@ttt_agent}")).trim(), "Ay Ay")
    assert.match(await run(inPane("s3"), "teammate", "rename", "Cee"), /renamed claude-s3 to Cee.*\n# no live tmux pane to update\n$/)
    assert.equal((await raw(socket, "display-message", "-p", "-t", pane, "#{window_name} #{@ttt_agent}")).trim(), "Ay Ay")
    // ACC-51: the chat ID decides inside the pane too; a plain shell gets TTT_CHAT.
    await run(inPane(""), "send", "Demo:Ann", "--", "for-ann")
    // R6: Demo has no tmux session, so the badge sync stays silent.
    const sent = await tttEnv(home, chat("s2"), "send", "A:Cee", "--", "for-s3")
    assert.deepEqual([sent.code, sent.stderr], [0, ""])
    // T8: a sender from another session reads as SESSION:NAME.
    const forAnn = /\[1\/1\] A:Ay (ttt-\S+) [^]*for-ann/.exec(await run(inPane("s2"), "read"))?.[1] ?? assert.fail("A:Ay label")
    assert.match(await run(inPane("s2"), "thread", forAnn), /members: A:Ay, Ann[^]*A:Ay -> Ann [^]*\n {2}Ann: read /)
    await run(inPane("s2"), "send", "A:Ay", "--no-reply", "--", "back")
    assert.match(await run(inPane(""), "read"), /\[1\/1\] Demo:Ann ttt-\S+ [^]*back/)
    const shell = await run({ ...chat(""), TTT_CHAT: "" }, "join", "Demo", "--name", "Sh")
    const id = /^export TTT_CHAT=(\S+)\n# joined as Demo:Sh\n$/.exec(shell)?.[1]
    assert.ok(id !== undefined, shell)
    assert.match(await run({ ...chat(""), TTT_CHAT: id }, "whoami"), /name: Sh/)
    await refused(2, /ttt needs a registered tmux pane or a joined chat/, { ...chat(""), PATH: "" }, "read")
    const db = openReader(join(home, "ttt.sqlite"))
    try {
      assert.deepEqual(db.read((tx) => tx.all(sql`select m.body, t.name as recipient, r.state from receipts r join messages m on m.id = r.message_id
        join teammates t on t.id = r.recipient_id order by m.body`)), [{ body: "back", recipient: "Ay", state: "read" }, { body: "for-ann", recipient: "Ann", state: "read" }, { body: "for-s3", recipient: "Cee", state: "unread" }])
    } finally { db.close() }
    // --replace inside the pane moves the pane itself to the joined teammate and restamps it.
    assert.match(await run(inPane("s5"), "join", "--name", "Zed", "--replace"), /^joined as A:Zed\n$/)
    assert.match(await run(inPane(""), "whoami"), /name: Zed/)
    assert.equal((await raw(socket, "show-options", "-pqv", "-t", pane, "@ttt_agent")).trim(), "Zed")
  } finally { await dispose(home) }
})

test("T2/T3 session create, --tmux attach, join binding, rename, session and teammate list", async() => {
  const home = await tempHome()
  const { socket } = await server("sessions")
  const path = (await raw(socket, "display-message", "-p", "#{socket_path}")).trim()
  const env = { TMUX: `${path},0,0`, TMUX_PANE: "", CODEX_THREAD_ID: "", OPENCODE_SESSION_ID: "", TTT_CHAT: "", CLAUDE_CODE_SESSION_ID: "" }
  const run = async(...args: string[]): Promise<string> => { const done = await tttEnv(home, env, ...args); assert.equal(done.code, 0, done.stderr); return done.stdout }
  const bound = (): unknown => { const db = openReader(join(home, "ttt.sqlite")); try { return db.read((tx) => tx.all(sql`select s.name, count(b.id) as tmux
    from sessions s left join tmux_session_bindings b on b.session_id = s.id and b.active = 1 group by s.id order by s.name_key`)) } finally { db.close() } }
  try {
    assert.equal(await run("session", "create", "--name", "Biz"), "created session Biz\n")
    assert.equal(await run("session", "create", "--name", "Biz"), "session Biz exists\n")
    // A4: --tmux attaches a new tmux session to the board-only Biz; an existing tmux session is refused.
    assert.match(await run("session", "create", "--name", "Biz", "--tmux"), /attach with: tmux attach -t Biz\nsession Biz bound to tmux session Biz\n$/)
    const again = await tttEnv(home, env, "session", "create", "--name", "Biz", "--tmux")
    assert.deepEqual([again.code, again.stderr], [1, "ttt: tmux session already exists: Biz\n"])
    // A1: a join from a pane of an unknown session creates it and binds its tmux session, not the pane.
    const pane = await paneOf(socket, "A:A")
    const joined = await tttEnv(home, { ...env, TMUX_PANE: pane, CLAUDE_CODE_SESSION_ID: "c1" }, "join", "--name", "Ann")
    assert.equal(joined.stdout, "joined as A:Ann\n", joined.stderr)
    assert.deepEqual(bound(), [{ name: "A", tmux: 1 }, { name: "Biz", tmux: 1 }])
    // Rename: board session, then the bound tmux session by ID; a taken tmux name is refused first.
    const taken = await tttEnv(home, env, "session", "rename", "Biz", "A")
    assert.deepEqual([taken.code, taken.stderr], [1, "ttt: tmux session already exists: A\n"])
    assert.equal(await run("session", "rename", "Biz", "Shop"), "renamed session Biz to Shop\n")
    assert.match(await raw(socket, "list-sessions", "-F", "#{session_name}"), /^A\nShop\n$/)
    assert.equal(await run("session", "list"), "NAME  TEAMMATES  TMUX\nA     1          yes\nShop  0          yes\n")
    // T3: a chat-only teammate, a live pane and a closed pane; --all and --json for another session too.
    const seat = async(window: string): Promise<string> => {
      const id = (await raw(socket, "new-window", "-d", "-t", "A:", "-n", window, "-P", "-F", "#{pane_id}", "sh")).trim()
      assert.match(await run2(id, "whoami"), new RegExp(`name: ${window}`))
      return id
    }
    const run2 = async(id: string, ...args: string[]): Promise<string> => { const done = await tttEnv(home, { ...env, TMUX_PANE: id }, ...args); assert.equal(done.code, 0, done.stderr); return done.stdout }
    const bee = await seat("Bee")
    await raw(socket, "kill-pane", "-t", await seat("Gone"))
    await run("session", "create", "--name", "Ops")
    await tttEnv(home, { ...env, CLAUDE_CODE_SESSION_ID: "c2" }, "join", "Ops", "--name", "Cy")
    assert.equal(await run2(bee, "teammate", "list"), "NAME  HARNESS  WINDOW\nAnn   claude   -\nBee   -        Bee\nGone  -        -\n")
    // An owner shell (no pane, no join) lists too.
    assert.equal(await run("teammate", "list", "--session", "Ops", "--json"), `${JSON.stringify([{ session: "Ops", name: "Cy", harness: "claude", window: null }])}\n`)
    assert.match(await run2(bee, "teammate", "list", "--all"), /^SESSION {2}NAME {2}HARNESS {2}WINDOW\nA {8}Ann[^]*\nOps {6}Cy {4}claude {3}-\n$/)
    // A name with no active binding is history: --offline lists it, send --all skips it, a direct send still queues.
    await tttEnv(home, { ...env, CLAUDE_CODE_SESSION_ID: "c3" }, "join", "A", "--name", "Old")
    await tttEnv(home, { ...env, CLAUDE_CODE_SESSION_ID: "c3" }, "leave")
    assert.doesNotMatch(await run2(bee, "teammate", "list"), /Old/)
    assert.match(await run2(bee, "teammate", "list", "--offline"), /\nOld {3}- {8}-\n$/)
    assert.equal(await run("teammate", "list", "--session", "Shop"), "no joined teammates; ttt teammate list --offline shows names with no seat\n")
    const wide = await run2(bee, "send", "--all", "--no-reply", "--", "hi")
    assert.match(wide, /Ann/)
    assert.doesNotMatch(wide, /Old/)
    assert.match(await run2(bee, "send", "Old", "--no-reply", "--", "later"), /-> Old/)
  } finally { await dispose(home) }
})

test("ACC-61/70 join stores each chat's wake route without secrets; --replace deletes the old Claude trigger", async() => {
  const home = await tempHome()
  const state = join(home, "state")
  const secret = `pw-${randomUUID()}`
  // Fake OpenCode service: it serves sessions o1 and o3 behind Basic auth; o3 knows only the PATCH rename.
  const titles = new Map([["o1", ""], ["o3", "Fix bug"]])
  const renames: string[] = []
  const service = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk: Buffer) => { body += chunk.toString() })
    req.on("end", () => {
      if (req.url === "/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations") {
        const { cascadeId, annotations, mergeAnnotations } = JSON.parse(body) as { cascadeId: string; annotations: { title: string }; mergeAnnotations: boolean }
        renames.push(`agy ${String(req.headers["x-codeium-csrf-token"])} ${cascadeId} ${annotations.title} ${String(mergeAnnotations)}`)
        return void res.writeHead(200).end("{}")
      }
      const [, id = "", rename] = /^\/api\/session\/(\w+)(\/rename)?$/.exec(req.url ?? "") ?? []
      const auth = req.headers.authorization === `Basic ${Buffer.from(`opencode:${secret}`).toString("base64")}`
      if (!auth || !titles.has(id) || (rename !== undefined && id === "o3")) return void res.writeHead(404).end("{}")
      if (req.method !== "GET") {
        const { title } = JSON.parse(body) as { title: string }
        titles.set(id, title)
        renames.push(`${req.method ?? ""} ${id} ${title}`)
      }
      res.writeHead(200).end(JSON.stringify({ data: { title: titles.get(id) } }))
    })
  })
  await new Promise<void>((done) => service.listen(0, "127.0.0.1", done))
  const { port } = service.address() as AddressInfo
  const chat = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ TMUX: "", TMUX_PANE: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "",
    OPENCODE_SESSION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "", TTT_CHAT: "", XDG_STATE_HOME: state, CODEX_HOME: join(home, "codex"), ...env })
  const joined = async(env: NodeJS.ProcessEnv, name: string, ...args: string[]): Promise<string> => {
    const done = await tttEnv(home, chat(env), "join", "Demo", "--name", name, ...args)
    assert.equal(done.code, 0, done.stderr)
    return done.stdout
  }
  const routes = (): unknown => { const db = openReader(join(home, "ttt.sqlite")); try {
    return db.read((tx) => tx.all(sql`select descriptor, route from runtime_bindings where active = 1 order by descriptor`))
  } finally { db.close() } }
  try {
    await mkdir(join(state, "opencode"), { recursive: true })
    await writeFile(join(state, "opencode", "service.json"), JSON.stringify({ url: `http://127.0.0.1:${String(port)}`, pid: 1, password: secret }), { mode: 0o600 })
    await joined({ OPENCODE_SESSION_ID: "o1" }, "O")
    await joined({ OPENCODE_SESSION_ID: "o3" }, "Q")
    await joined({ OPENCODE_SESSION_ID: "o1" }, "O")
    // The chat title names the teammate: a new one, the old title kept after the stamp, a rejoin untouched.
    assert.deepEqual(renames.map((line) => line.replace(/\d{6}_\d{4}/, "STAMP")), ["POST o1 O-STAMP", "PATCH o3 Q-STAMP-Fix bug"])
    // Standalone or --server chat: no registration serves it, so it joins with no route (REQ-38 fallback).
    assert.match(await joined({ OPENCODE_SESSION_ID: "o2" }, "P"), /no OpenCode service registration serves this chat/)
    await joined({ CODEX_THREAD_ID: "x1" }, "X")
    await joined({ CLAUDE_CODE_SESSION_ID: "c1" }, "C")
    const wake = join(home, "wake")
    assert.deepEqual(routes(), [
      { descriptor: "c1", route: canonicalJson({ trigger: join(wake, "c1") }) },
      { descriptor: "o1", route: canonicalJson({ registration: join(state, "opencode", "service.json") }) },
      { descriptor: "o2", route: null },
      { descriptor: "o3", route: canonicalJson({ registration: join(state, "opencode", "service.json") }) },
      { descriptor: "x1", route: canonicalJson({ codexHome: join(home, "codex"), cwd: process.cwd() }) },
    ])
    await ttt(home, "daemon", "stop")
    assert.ok(!(await readFile(join(home, "ttt.sqlite"))).includes(secret), "the store never holds the service password")
    // ACC-70 replace arm: c2 takes C; c1's trigger and .fired go; an unrelated trigger stays.
    // c1's join left its Claude title marker; the replace removes it too, and c2's join leaves its own.
    for (const file of ["c1", "c1.fired", "c9"]) await writeFile(join(wake, file), "")
    await joined({ CLAUDE_CODE_SESSION_ID: "c2" }, "C", "--replace")
    assert.deepEqual((await readdir(wake)).sort(), ["c9", "claude-c2.title"])
    // Codex: thread/read gives the old name, thread/name/set the new one; a rejoin sees NAME- and sets nothing.
    const names = new Map([["x2", "Plan"]])
    const control = codexControlServer(({ method, params }) => {
      const { threadId, name } = (params ?? {}) as { threadId: string; name: string }
      if (method === "thread/name/set") { names.set(threadId, name); renames.push(`codex ${name}`) }
      return { result: method === "thread/read" ? { thread: { name: names.get(threadId) ?? null } } : {} }
    })
    await mkdir(join(home, "codex", "app-server-control"), { recursive: true })
    await new Promise<void>((done) => control.listen(join(home, "codex", "app-server-control", "app-server-control.sock"), done))
    await joined({ CODEX_THREAD_ID: "x2" }, "Y")
    await joined({ CODEX_THREAD_ID: "x2" }, "Y")
    control.close()
    // agy: the old title from the read-only summaries db, the new one by UpdateConversationAnnotations with the CSRF token.
    const agyHome = join(home, ".gemini", "antigravity-cli")
    await mkdir(agyHome, { recursive: true })
    const summaries = new DatabaseSync(join(agyHome, "conversation_summaries.db"))
    summaries.exec("create table conversation_summaries (conversation_id text, title text); insert into conversation_summaries values ('g1', 'Ask')")
    summaries.close()
    await joined({ HOME: home, ANTIGRAVITY_CONVERSATION_ID: "g1", ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${String(port)}`, ANTIGRAVITY_CSRF_TOKEN: "csrf" }, "G")
    assert.deepEqual(renames.slice(2).map((line) => line.replace(/\d{6}_\d{4}/, "STAMP")),
      ["codex Y-STAMP-Plan", "agy csrf g1 G-STAMP-Ask true"])
  } finally {
    service.close()
    await dispose(home)
  }
})

test("ACC-47 create registers the new pane at once; --standalone creates no teammate", async() => {
  const { home } = await seededHome()
  await writeFile(join(home, "config.jsonc"), JSON.stringify({ notifySeconds: 1, tmux: { inputSettleMs: 50, postPasteMs: 50, enterPresses: 1, postSendMs: 50 } }))
  const { socket } = await server("acc47")
  const pane = await paneOf(socket, "A:A")
  const tmuxEnv = `${(await raw(socket, "display-message", "-p", "#{socket_path}")).trim()},0,0`
  const as = (...args: string[]) => tttEnv(home, { TMUX: tmuxEnv, TMUX_PANE: pane }, ...args)
  const rows = (query: string): Record<string, unknown>[] => {
    const db = openReader(join(home, "ttt.sqlite"))
    try { return db.read((tx) => tx.all(sql.raw(query))) } finally { db.close() }
  }
  try {
    const created = await as("tmux", "create", "--pane", "BAR", "--shell")
    assert.equal(created.code, 0, created.stderr)
    const bar = /created pane (%\d+)/.exec(created.stdout)?.[1]
    assert.ok(bar !== undefined, created.stdout)
    const [row] = rows("select t.id, b.descriptor, b.active from teammates t join runtime_bindings b on b.teammate_id = t.id where t.name = 'BAR'")
    assert.deepEqual([row?.["active"], JSON.parse(String(row?.["descriptor"])).pane.id], [1, bar], "BAR is bound to the new pane, not the caller")
    const sent = await as("send", "BAR", "--no-reply", "--", "hello BAR")
    assert.equal(sent.code, 0, sent.stderr)
    assert.deepEqual(rows("select recipient_id from receipts").map((receipt) => receipt["recipient_id"]), [row?.["id"]])
    for (let i = 0; i < 50 && !(await raw(socket, "capture-pane", "-p", "-t", bar)).includes("1 new from A"); i++) await sleep(100)
    assert.match(await raw(socket, "capture-pane", "-p", "-t", bar), /ttt: 1 new from A/)

    const plain = await as("tmux", "create", "--pane", "W", "--standalone", "--", "sleep", "60")
    assert.equal(plain.code, 0, plain.stderr)
    const w = /created pane (%\d+)/.exec(plain.stdout)?.[1]
    assert.ok(w !== undefined, plain.stdout)
    assert.deepEqual([(await raw(socket, "show-options", "-pqv", "-t", w, "@ttt_agent")).trim(), rows("select id from teammates where name = 'W'").length], ["", 0])
    const lost = await as("send", "W", "--", "nobody")
    assert.deepEqual([lost.code, /unknown target: W/.test(lost.stderr)], [1, true])
    assert.equal((await as("tmux", "create", "--pane", "--standalone", "--harness")).code, 2)
  } finally { await dispose(home) }
})

test("ACC-45 renames keep mail, threads and replies on the ID and reserve one previous name", async() => {
  const { home } = await seededHome()
  const { socket } = await server("acc45", [], ["mike", "ann"])
  const path = (await raw(socket, "display-message", "-p", "#{socket_path}")).trim()
  const seats = { mike: await paneOf(socket, "A:mike"), ann: await paneOf(socket, "A:ann") }
  const as = (seat: keyof typeof seats, ...args: string[]) => tttEnv(home, { TMUX: `${path},0,0`, TMUX_PANE: seats[seat] }, ...args)
  const rows = (query: string): Record<string, unknown>[] => {
    const db = openReader(join(home, "ttt.sqlite"))
    try { return db.read((tx) => tx.all(sql.raw(query))) } finally { db.close() }
  }
  const names = (): string[] => rows("select name, previous_name from teammates where origin = 'tmux' and name not in ('Alice', 'Bob') order by created_at")
    .map((row) => `${String(row["name"])}/${String(row["previous_name"])}`)
  const windows = async(): Promise<string> => (await raw(socket, "list-windows", "-t", "A", "-F", "#{window_name}")).trim().replaceAll("\n", ",")
  const ok = async(run: Promise<Awaited<ReturnType<typeof tttEnv>>>): Promise<string> => {
    const done = await run
    assert.equal(done.code, 0, done.stderr)
    return done.stdout
  }
  try {
    await ok(as("mike", "whoami"))
    await ok(as("ann", "send", "mike", "--subject", "plan", "--", "queued"))
    const [mike] = rows("select id from teammates where name = 'mike'")
    const before = rows("select recipient_id, state from receipts")
    assert.match(await ok(as("mike", "teammate", "rename", "alex")), /^renamed mike to alex; mike stays reserved for you\n/)
    assert.deepEqual([names(), await windows()], [["alex/mike", "ann/null"], "A,alex,ann"])
    assert.deepEqual(rows("select recipient_id, state from receipts"), before)
    assert.equal(rows("select id from teammates where name = 'alex'")[0]?.["id"], mike?.["id"])

    const refused = await as("ann", "send", "mike", "--", "lost")
    assert.deepEqual([refused.code, rows("select id from messages").length], [1, 1])
    assert.match(refused.stderr, new RegExp(`RENAMED: mike is now alex \\(${String(mike?.["id"])}\\)`))
    assert.match(await ok(as("mike", "read")), /queued/)
    const [root] = rows("select id from messages")
    await ok(as("mike", "reply", String(root?.["id"]), "--no-reply", "--", "on it"))
    assert.deepEqual(rows("select sender_id, thread_id from messages order by store_seq").map((row) => row["sender_id"] === mike?.["id"] ? "alex" : "ann"), ["ann", "alex"])

    const conflict = await as("ann", "teammate", "rename", "mike")
    assert.deepEqual([conflict.code, /IDENTITY_CONFLICT/.test(conflict.stderr), names()], [1, true, ["alex/mike", "ann/null"]])
    await ok(as("mike", "teammate", "rename", "mike"))
    assert.deepEqual([names(), await windows()], [["mike/alex", "ann/null"], "A,mike,ann"])
    await ok(as("mike", "teammate", "rename", "bob"))
    await ok(as("ann", "teammate", "rename", "alex"))
    assert.deepEqual([names(), await windows()], [["bob/mike", "alex/ann"], "A,bob,alex"])
    assert.equal((await raw(socket, "show-options", "-pqv", "-t", seats.mike, "@ttt_agent")).trim(), "bob")
  } finally { await dispose(home) }
})

test("a known offline teammate reconnects with its existing IDs and queued mail", async() => {
  const { socket, tmux } = await server("offline")
  const { db, ops } = await database()
  const sessionId = randomUUID()
  const teammateId = randomUUID()
  const at = new Date().toISOString()
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${sessionId}, 'MAIN', 'main', ${at})`)
    tx.run(sql`insert into teammates (id,session_id,name,name_key,origin,created_at) values (${teammateId}, ${sessionId}, 'OLD', 'old', 'imported', ${at})`)
    return { value: undefined, changed: true }
  })
  // A registered caller queues mail for the offline identity; no destination seat exists yet.
  const callerPane = (await raw(socket, "split-window", "-d", "-t", "A:A", "-P", "-F", "#{pane_id}", "sh")).trim()
  const caller = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, callerPane, "MAIN", "C"), targets: [] } }))
  const callerRef = caller.resolved?.actor
  if (callerRef === undefined) throw new Error("expected the caller registration")
  const base = send({ incarnation: db.incarnation, targets: 1 })
  const queued = ops.execute({ ...base, input: { ...base.input, actor: callerRef, targets: [{ sessionId, teammateId }] } })
  assert.equal(queued.outcome, "committed")
  const pane = await paneOf(socket, "A:A")
  const reply = ops.execute(read({ incarnation: db.incarnation, registration: { actor: await claim(tmux, pane, "MAIN", "OLD"), targets: [] } }))
  assert.ok(reply.resolved)
  assert.equal(reply.resolved.actor.sessionId, sessionId)
  assert.equal(reply.resolved.actor.teammateId, teammateId)
  if (reply.result.op !== "read") throw new Error("expected a read result")
  assert.equal(reply.result.data.items.length, 1, "queued mail survives the offline period")
  assert.equal(counts(db).sessions, 1)
  assert.equal(counts(db).teammates, 2)
  assert.equal(counts(db).bindings, 2)
})

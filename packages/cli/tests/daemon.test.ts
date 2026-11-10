/**
 * Daemon lifecycle against the real source entry. The daemon must not inherit this test runner:
 * start/guardian copy process.execArgv, and a node:test flag would spawn another test process.
 */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { after, test } from "node:test"

import { acquireOwnership, canonicalHome, probeOwnership, socketPath } from "../src/daemon/ownership.ts"
import { daemonSettings } from "../src/settings.ts"

const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const LIMIT = 64 * 1024
const homes: string[] = []
const live = new Set<Child>()
const traces = new Set<string>()
const seen = new Map<number, { start: string; mode: string; home: string }>()

type Result = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
type Child = ChildProcess & { result: Promise<Result> }

function launch(home: string, args: string[], extra: NodeJS.ProcessEnv = {}): Child {
  const trace = extra["TTT_TEST_DAEMON_TRACE"] ?? join(TRACE_DIR, `trace-${randomUUID()}.jsonl`)
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...process.env, TTT_HOME: home, NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  }) as Child
  let stdout = ""
  let stderr = ""
  const take = (current: string, chunk: string): string => (current + chunk).slice(-LIMIT)
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => { stdout = take(stdout, chunk) })
  child.stderr?.on("data", (chunk: string) => { stderr = take(stderr, chunk) })
  child.result = new Promise((resolve) => {
    child.once("error", () => { resolve({ code: null, signal: null, stdout, stderr }) })
    child.once("close", (code, signal) => { resolve({ code, signal, stdout, stderr }) })
  })
  live.add(child)
  void child.result.then(() => { live.delete(child) })
  traces.add(trace)
  return child
}

async function finished(child: Child, timeoutMs: number): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    child.result,
    new Promise<Result>((resolve) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL")
        resolve({ code: null, signal: "SIGKILL", stdout: "", stderr: "test child exceeded its deadline" })
      }, timeoutMs)
    }),
  ])
  clearTimeout(timer)
  if (result.stderr === "test child exceeded its deadline") await child.result
  return result
}

function startTicks(stat: string): string {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  return rest[19] ?? ""
}

async function identity(pid: number): Promise<{ start: string; cmd: string } | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    const cmd = await readFile(`/proc/${pid}/cmdline`)
    const start = startTicks(stat)
    if (!start) return undefined
    return { start, cmd: cmd.toString() }
  } catch { return undefined }
}

async function remember(): Promise<void> {
  for (const trace of traces) {
    const text = await readFile(trace, "utf8").catch(() => "")
    for (const line of text.trim().split("\n")) {
      let row: { event?: string; pid?: number; mode?: string; start?: string; home?: string }
      try { row = JSON.parse(line) as { event?: string; pid?: number; mode?: string; start?: string; home?: string } } catch { continue }
      if (row.event !== "process-start" || !row.pid || !row.start || !row.home) continue
      if (row.mode !== "--ttt-guardian" && row.mode !== "--ttt-candidate") continue
      if (seen.has(row.pid)) continue
      seen.set(row.pid, { start: row.start, mode: row.mode, home: row.home })
    }
  }
}

async function reap(pid: number): Promise<void> {
  const expected = seen.get(pid)
  if (!expected) return
  const matches = (value: { start: string; cmd: string } | undefined): boolean => value?.start === expected.start
    && value.cmd.includes(expected.mode) && value.cmd.includes(expected.home)
  const current = await identity(pid)
  if (!matches(current)) return
  try { process.kill(pid, "SIGTERM") } catch { /* already exited */ }
  const deadline = Date.now() + 1000
  while (matches(await identity(pid)) && Date.now() < deadline) await sleep(25)
  if (matches(await identity(pid))) {
    try { process.kill(pid, "SIGKILL") } catch { /* already exited */ }
  }
  const gone = Date.now() + 1000
  while (matches(await identity(pid)) && Date.now() < gone) await sleep(25)
  if (matches(await identity(pid))) throw new Error(`owned process ${pid} still present`)
}

async function stopOwned(): Promise<void> {
  await Promise.all([...live].map(async(child) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    child.kill("SIGTERM")
    await finished(child, 2000)
  }))
  await remember()
  for (const pid of seen.keys()) await reap(pid)
  await remember()
  for (const pid of seen.keys()) await reap(pid)
}

after(async() => {
  try { await stopOwned() } catch(error) {
    process.stderr.write(`owned processes still present; homes kept: ${homes.join(", ")}\n`)
    throw error
  }
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

async function freshHome(): Promise<string> {
  await mkdir(TRACE_DIR, { recursive: true })
  const home = await mkdtemp(join(tmpdir(), "ttt-daemon-"))
  homes.push(home)
  return home
}

async function tracePath(): Promise<string> {
  await mkdir(TRACE_DIR, { recursive: true })
  return join(TRACE_DIR, `trace-${randomUUID()}.jsonl`)
}

async function released(home: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (probeOwnership(home) !== "available" && Date.now() < deadline) await sleep(25)
  assert.equal(probeOwnership(home), "available")
}

function statusOf(stdout: string): { state: string; instanceId: string; home: string; configRevision?: string } {
  const value: unknown = JSON.parse(stdout)
  assert.equal(typeof value, "object")
  assert.ok(value !== null)
  const row = value as Record<string, unknown>
  assert.equal(typeof row["state"], "string")
  if (row["state"] !== "stopped" && row["state"] !== "unreachable") assert.equal(typeof row["instanceId"], "string")
  assert.equal(typeof row["home"], "string")
  const status: { state: string; instanceId: string; home: string; configRevision?: string } = {
    state: row["state"] as string, instanceId: row["instanceId"] as string, home: row["home"] as string,
  }
  if (row["configRevision"] !== undefined) {
    assert.equal(typeof row["configRevision"], "string")
    status.configRevision = row["configRevision"] as string
  }
  return status
}

test("direct source start reaches ready and stop releases ownership", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const status = statusOf(started.stdout)
  assert.equal(status.state, "ready")
  assert.equal(status.home, home)
  assert.equal(probeOwnership(home), "held")

  const again = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(again.code, 0, again.stderr)
  assert.equal(statusOf(again.stdout).instanceId, status.instanceId)

  const stopped = await finished(launch(home, ["daemon", "stop"]), 12_000)
  assert.equal(stopped.code, 0, stopped.stderr)
  const stop: unknown = JSON.parse(stopped.stdout)
  assert.equal(typeof stop, "object")
  assert.ok(stop !== null)
  assert.equal((stop as { instanceId?: unknown }).instanceId, status.instanceId)
  await released(home)
  const log = await readFile(join(home, "logs", "daemon.log"), "utf8").catch(() => "")
  assert.equal(log.includes("daemon resource shutdown failed"), false, log)
})

test("foreground daemon stops and leaves ownership available", async() => {
  const home = await freshHome()
  const child = launch(home, ["--daemon"])
  const deadline = Date.now() + 5000
  let current: ReturnType<typeof statusOf> | undefined
  let last = ""
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break
    const status = await finished(launch(home, ["daemon", "status"]), 2000)
    last = status.stdout
    if (status.code === 0 && (status.stdout.includes("\"state\":\"ready\"") || status.stdout.includes("\"state\":\"unavailable\""))) {
      current = statusOf(status.stdout)
      break
    }
    await sleep(25)
  }
  const early = child.exitCode !== null || child.signalCode !== null ? await child.result : undefined
  assert.equal(current?.state, "ready", JSON.stringify({ last, early, probe: probeOwnership(home) }))
  const stopped = await finished(launch(home, ["daemon", "stop"]), 12_000)
  assert.equal(stopped.code, 0, stopped.stderr)
  const finishedChild = await finished(child, 3000)
  assert.equal(finishedChild.code, 0, finishedChild.stderr)
  await released(home)
})

test("status and stop do not parse an invalid settings file", async() => {
  const home = await freshHome()
  await writeFile(join(home, "config.jsonc"), "{ not json")
  const status = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(status.code, 0, status.stderr)
  const value: unknown = JSON.parse(status.stdout)
  assert.equal((value as { state?: unknown }).state, "stopped")
  const stopped = await finished(launch(home, ["daemon", "stop"]), 2000)
  assert.equal(stopped.code, 0, stopped.stderr)
  const stop: unknown = JSON.parse(stopped.stdout)
  assert.equal((stop as { instanceId?: unknown }).instanceId, null)
  const help = await finished(launch(home, ["daemon", "--help"]), 2000)
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /usage: ttt daemon/)
})

test("socket pathname over 107 bytes exits before ownership", async() => {
  const root = await freshHome()
  const home = join(root, "x".repeat(90))
  const started = await finished(launch(home, ["daemon", "start"]), 3000)
  assert.equal(started.code, 2, started.stderr)
  assert.match(started.stderr, /107/)
  assert.equal(probeOwnership(home), "missing")
})

test("legacy boards without a database stay unavailable until targeted stop", async() => {
  const home = await freshHome()
  await mkdir(join(home, "boards", "old"), { recursive: true })
  await writeFile(join(home, "boards", "old", "board.json"), "{}\n")
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const status = statusOf(started.stdout)
  assert.equal(status.state, "unavailable")
  const body: unknown = JSON.parse(started.stdout)
  assert.equal((body as { application?: { code?: string } }).application?.code, "MIGRATION_REQUIRED")
  const again = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(again.code, 0, again.stderr)
  assert.equal(statusOf(again.stdout).instanceId, status.instanceId)
  const stopped = await finished(launch(home, ["daemon", "stop"]), 12_000)
  assert.equal(stopped.code, 0, stopped.stderr)
  await released(home)
})

test("stale stop does not replace the live owner", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const status = statusOf(started.stdout)
  const stale = await exchange(home, Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "stop", instanceId: "00000000-0000-4000-8000-000000000000" })}\n`))
  assert.equal(stale.closed, false)
  assert.equal(firstFrame(stale.text)["code"], "STALE_INSTANCE")
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).instanceId, status.instanceId)
  const stopped = await finished(launch(home, ["daemon", "stop"]), 12_000)
  assert.equal(stopped.code, 0, stopped.stderr)
  await released(home)
})

test("config revision stays stable across home and changes with settings", async() => {
  const home = await freshHome()
  const first = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(first.code, 0, first.stderr)
  const revision = statusOf(first.stdout).configRevision
  assert.match(revision ?? "", /^[0-9a-f]{64}$/)
  const second = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(second.stdout).configRevision, revision)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
  await writeFile(join(home, "config.jsonc"), "{\"notifySeconds\":9}\n")
  const changed = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(changed.code, 0, changed.stderr)
  assert.notEqual(statusOf(changed.stdout).configRevision, revision)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

const PRELOAD = new URL("../../../.orchestrator/scripts/verification/foundation-store/daemon-preload.mjs", import.meta.url).pathname
const TRACE_DIR = new URL("../../../.orchestrator/tmp/task-14/", import.meta.url).pathname

/** Writes raw bytes on a fresh socket; `closed` is whether the daemon closed it within 1 s of its first frame. */
function exchange(home: string, frame: Buffer): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(home))
    let text = ""
    let grace: ReturnType<typeof setTimeout> | undefined
    const deadline = setTimeout(() => { socket.destroy(); reject(new Error("daemon neither answered nor closed")) }, 7000)
    const finish = (closed: boolean): void => { clearTimeout(deadline); clearTimeout(grace); resolve({ text, closed }); socket.destroy() }
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      text += chunk
      if (grace === undefined && text.includes("\n")) grace = setTimeout(() => { finish(false) }, 1000)
    })
    socket.once("close", () => { finish(true) })
    socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error) })
    socket.write(frame)
  })
}
function firstFrame(text: string): Record<string, unknown> {
  assert.ok(text.includes("\n"), `no complete frame: ${text}`)
  return JSON.parse(text.slice(0, text.indexOf("\n"))) as Record<string, unknown>
}

type Peer = { send: (frame: unknown) => void; next: (limit?: number) => Promise<Record<string, unknown>>; closed: Promise<void>; destroy: () => void }
/** A persistent raw socket with queued newline frames, so one connection can carry several answers. */
function peer(home: string): Peer {
  const socket = createConnection(socketPath(home))
  const lines: Record<string, unknown>[] = []
  const waiters: ((line: Record<string, unknown>) => void)[] = []
  let text = ""
  socket.setEncoding("utf8")
  socket.on("data", (chunk: string) => {
    text += chunk
    for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n")) {
      const line = JSON.parse(text.slice(0, newline)) as Record<string, unknown>
      text = text.slice(newline + 1)
      const waiter = waiters.shift()
      if (waiter === undefined) lines.push(line)
      else waiter(line)
    }
  })
  const closed = new Promise<void>((resolve) => { socket.once("close", () => { resolve() }) })
  socket.on("error", () => { socket.destroy() })
  return {
    send: (frame) => { socket.write(`${JSON.stringify(frame)}\n`) },
    next: (limit = 8000) => new Promise((resolve, reject) => {
      const queued = lines.shift()
      if (queued !== undefined) { resolve(queued); return }
      const timer = setTimeout(() => { reject(new Error("no daemon answer on the persistent socket")) }, limit)
      waiters.push((line) => { clearTimeout(timer); resolve(line) })
    }),
    closed,
    destroy: () => { socket.destroy() },
  }
}

/** Starts a traced daemon with an optional test fault and returns its candidate (socket owner) PID. */
async function tracedStart(home: string, fault?: string): Promise<{ trace: string; started: Result; pid: number }> {
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, ...fault === undefined ? {} : { TTT_TEST_DAEMON_FAULT: fault },
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string })
  const candidate = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")
  assert.ok(candidate)
  return { trace, started, pid: candidate.pid }
}

async function ownershipReleased(home: string): Promise<void> {
  const deadline = Date.now() + 8000
  while (probeOwnership(home) === "held" && Date.now() < deadline) await sleep(25)
  assert.equal(probeOwnership(home), "available")
}

test("restore marker stays unavailable and does not start readers", async() => {
  const home = await freshHome()
  await mkdir(join(home, "recovery"), { recursive: true })
  await writeFile(join(home, "recovery", "restore.json"), "{}\n")
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace,
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const body: unknown = JSON.parse(started.stdout)
  assert.equal((body as { application?: { code?: string } }).application?.code, "RESTORE_REQUIRED")
  const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; role?: string })
  assert.equal(lines.some((line) => line.event === "worker-start" && line.role === "writer"), true)
  assert.equal(lines.some((line) => line.role === "reader"), false)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("unexpected writer exit releases ownership", async() => {
  const home = await freshHome()
  const { pid } = await tracedStart(home, "kill-writer")
  process.kill(pid, "SIGUSR2")
  await ownershipReleased(home)
  const after = await finished(launch(home, ["daemon", "status"]), 2000)
  const value: unknown = JSON.parse(after.stdout)
  assert.equal((value as { state?: unknown }).state, "stopped")
})

test("dripped control input closes on the original deadline", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const closed = await new Promise<boolean>((resolve) => {
    const socket = createConnection(join(home, "run", "ttt.sock"))
    const timer = setTimeout(() => { socket.destroy(); resolve(false) }, 7000)
    socket.once("error", () => { clearTimeout(timer); resolve(true) })
    socket.once("close", () => { clearTimeout(timer); resolve(true) })
    socket.write("{")
    const drip = setInterval(() => { socket.write(" ") }, 1000)
    socket.once("close", () => { clearInterval(drip) })
  })
  assert.equal(closed, true)
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("late prepared is killed by the guardian", async() => {
  const home = await freshHome()
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, TTT_TEST_DAEMON_FAULT: "late-prepared",
  }), 8000)
  const traceText = await readFile(trace, "utf8").catch(() => "")
  assert.equal(started.code, 4, `${started.stderr}\n${traceText}`)
  const lines = traceText.trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string; code?: number | null })
  assert.equal(lines.some((line) => line.event === "prepared"), true)
  const candidatePid = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")?.pid
  const guardianPid = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-guardian")?.pid
  assert.ok(candidatePid)
  assert.ok(guardianPid)
  const deadline = Date.now() + 3000
  let after = traceText
  while (Date.now() < deadline) {
    after = await readFile(trace, "utf8")
    const events = after.trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; code?: number | null })
    const guardian = events.find((line) => line.event === "process-exit" && line.pid === guardianPid)
    let candidateGone = false
    try { process.kill(candidatePid, 0) } catch { candidateGone = true }
    if (candidateGone && guardian?.code === 1 && probeOwnership(home) !== "held") break
    await sleep(25)
  }
  const events = after.trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; code?: number | null })
  assert.throws(() => { process.kill(candidatePid, 0) }, after)
  assert.equal(events.find((line) => line.event === "process-exit" && line.pid === guardianPid)?.code, 1, after)
  assert.notEqual(probeOwnership(home), "held", after)
  const next = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(next.code, 0, next.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

/** A fake owner answering status (and stop, as draining) with the given ranges; `instanceId` omitted means a new one per reply. */
function fakeStatus(home: string, control: { min: number; max: number }, api: { min: number; max: number }, instanceId?: string): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let buffer = Buffer.alloc(0)
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        const newline = buffer.indexOf(10)
        if (newline < 0) return
        const request = JSON.parse(buffer.subarray(0, newline).toString()) as { callId: string; op: string }
        const id = instanceId ?? randomUUID()
        socket.end(`${JSON.stringify(request.op === "stop"
          ? { v: 1, callId: request.callId, kind: "stop", instanceId: id, state: "draining" }
          : { v: 1, callId: request.callId, kind: "status", home, instanceId: id, packageVersion: "0.2.0",
            configRevision: "ab".repeat(32), control, api, state: "ready", application: { kind: "unavailable", code: "STARTING" } })}\n`)
      })
    })
    server.once("error", reject)
    server.listen(socketPath(home), () => {
      resolve(() => new Promise((done) => { server.close(() => { done() }) }))
    })
  })
}

test("api range outside 1 still answers status; control range outside 1 does not", async() => {
  const home = await freshHome()
  await canonicalHome(home, true)
  const closeWide = await fakeStatus(home, { min: 1, max: 1 }, { min: 2, max: 2 })
  const wide = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(wide.code, 0, wide.stderr)
  assert.match(wide.stdout, /"min":2/)
  await closeWide()
  const closeControl = await fakeStatus(home, { min: 2, max: 2 }, { min: 1, max: 1 })
  const narrow = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(narrow.code, 4, narrow.stdout)
  assert.match(narrow.stderr, /UNSUPPORTED_CONTROL/)
  await closeControl()
})

test("unexpected reader exit releases ownership", async() => {
  const home = await freshHome()
  const { pid } = await tracedStart(home, "kill-reader")
  process.kill(pid, "SIGUSR2")
  await ownershipReleased(home)
  const restarted = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(restarted.code, 0, restarted.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("delayed reader close still stops within the shutdown deadline", async() => {
  const home = await freshHome()
  const { trace, pid } = await tracedStart(home, "delay-reader-close")
  const stopping = finished(launch(home, ["daemon", "stop"]), 12_000)
  const seen = Date.now() + 4000
  while (Date.now() < seen) {
    const text = await readFile(trace, "utf8")
    if (text.includes("worker-close-blocked")) break
    await sleep(25)
  }
  assert.match(await readFile(trace, "utf8"), /worker-close-blocked/)
  assert.equal(probeOwnership(home), "held")
  process.kill(pid, "SIGUSR1")
  const stopped = await stopping
  assert.equal(stopped.code, 0, stopped.stderr)
  await released(home)
})

test("busy ownership exits the candidate with code 75", async() => {
  const home = await freshHome()
  await canonicalHome(home, true)
  const release = acquireOwnership(home)
  const candidate = await finished(launch(home, ["--ttt-candidate", home, randomUUID(), "ab".repeat(32)]), 3000)
  assert.equal(candidate.code, 75, candidate.stderr)
  release()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("twelve contenders admit one instance", async() => {
  const home = await freshHome()
  const alias = `${home}-alias`
  await symlink(home, alias)
  const spellings = [home, alias, ...Array.from({ length: 10 }, () => home)]
  const results = await Promise.all(spellings.map((spelling) => finished(launch(spelling, ["daemon", "start"]), 8000)))
  for (const result of results) assert.equal(result.code, 0, result.stderr)
  const ids = results.map((result) => statusOf(result.stdout).instanceId)
  assert.equal(new Set(ids).size, 1)
  assert.equal(probeOwnership(home), "held")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
  await rm(alias, { force: true })
})

test("paused owner stays the only owner", async() => {
  const home = await freshHome()
  const { started, pid } = await tracedStart(home)
  process.kill(pid, "SIGSTOP")
  try {
    assert.equal(probeOwnership(home), "held")
    const raced = await finished(launch(home, ["daemon", "start"]), 8000)
    assert.notEqual(raced.code, 0, raced.stdout)
  } finally { process.kill(pid, "SIGCONT") }
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).instanceId, statusOf(started.stdout).instanceId)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("missing owner file stays missing", async() => {
  const home = await freshHome()
  const stopped = await finished(launch(home, ["daemon", "stop"]), 2000)
  assert.equal(stopped.code, 0, stopped.stderr)
  assert.equal(probeOwnership(home), "missing")
  await assert.rejects(lstat(join(home, "run", "owner.db")))
})

test("a nonsocket sentinel is refused and a dead socket is recovered", async() => {
  const home = await freshHome()
  await canonicalHome(home, true)
  await writeFile(socketPath(home), "not-a-socket")
  const refused = await finished(launch(home, ["daemon", "start"]), 3000)
  assert.notEqual(refused.code, 0, refused.stdout)
  assert.equal(await readFile(socketPath(home), "utf8"), "not-a-socket")
  await rm(socketPath(home))
  const orphanTrace = await tracePath()
  const orphan = spawn(process.execPath, [], {
    env: { ...process.env, NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: orphanTrace, TTT_TEST_LISTEN: socketPath(home) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let orphanErr = ""
  orphan.stderr.setEncoding("utf8")
  orphan.stderr.on("data", (chunk: string) => { orphanErr += chunk })
  try {
    const up = Date.now() + 2000
    while (Date.now() < up) {
      try { if ((await lstat(socketPath(home))).isSocket()) break } catch { await sleep(10) }
    }
    const bound = await lstat(socketPath(home)).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${orphanErr}`, { cause: error })
    })
    assert.equal(bound.isSocket(), true, orphanErr)
    orphan.kill("SIGKILL")
    await new Promise((resolve) => { orphan.once("close", resolve) })
    await assert.rejects(() => new Promise((resolve, reject) => {
      const socket = createConnection(socketPath(home))
      socket.once("connect", () => { socket.destroy(); resolve(undefined) })
      socket.once("error", reject)
    }), (error: unknown) => error instanceof Error && "code" in error && error.code === "ECONNREFUSED")
  } finally {
    if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill("SIGKILL")
    if (orphan.exitCode === null && orphan.signalCode === null) await new Promise((resolve) => { orphan.once("close", resolve) })
  }
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("socket path accepts 106 and 107 bytes and rejects 108", async() => {
  const root = await freshHome()
  const limits = [106, 107, 108] as const
  for (const bytes of limits) {
    let home = join(root, "a")
    while (Buffer.byteLength(socketPath(home)) < bytes) home += "a"
    assert.equal(Buffer.byteLength(socketPath(home)), bytes)
    const started = await finished(launch(home, ["daemon", "start"]), 8000)
    if (bytes <= 107) {
      assert.equal(started.code, 0, started.stderr)
      await finished(launch(home, ["daemon", "stop"]), 12_000)
      await released(home)
    } else {
      assert.equal(started.code, 2, started.stderr)
      await assert.rejects(lstat(join(home, "run")))
    }
  }
  let marked = join(root, "e")
  while (Buffer.byteLength(socketPath(marked + "é")) <= 107) marked += "é"
  const over = Buffer.byteLength(socketPath(marked))
  const result = await finished(launch(marked, ["daemon", "start"]), 8000)
  if (over <= 107) {
    assert.equal(result.code, 0, result.stderr)
    await finished(launch(marked, ["daemon", "stop"]), 12_000)
    await released(marked)
  } else assert.equal(result.code, 2, result.stderr)
})

test("newer schema stays unavailable and the bumped file is unchanged by stop", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
  const dbPath = join(home, "ttt.sqlite")
  const db = new DatabaseSync(dbPath)
  db.exec("update store_meta set schema_version = schema_version + 1 where id = 1")
  db.close()
  const bumped = await readFile(dbPath)
  const names = (await readdir(home)).sort()
  const again = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(again.code, 0, again.stderr)
  const body: unknown = JSON.parse(again.stdout)
  assert.equal((body as { application?: { code?: string } }).application?.code, "STORE_NEWER")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
  assert.deepEqual(await readFile(dbPath), bumped)
  assert.deepEqual((await readdir(home)).sort(), names)
})

test("killing the start client still leaves one ready owner", async() => {
  const home = await freshHome()
  const child = launch(home, ["daemon", "start"])
  const deadline = Date.now() + 2000
  while (probeOwnership(home) !== "held" && Date.now() < deadline) await sleep(10)
  child.kill("SIGKILL")
  await child.result
  const status = await finished(launch(home, ["daemon", "status"]), 5000)
  const current = status.code === 0 ? statusOf(status.stdout) : undefined
  const until = Date.now() + 5000
  let ready = current
  while (ready?.state !== "ready" && Date.now() < until) {
    const next = await finished(launch(home, ["daemon", "status"]), 2000)
    if (next.code === 0 && next.stdout.includes("\"state\":\"ready\"")) ready = statusOf(next.stdout)
    await sleep(25)
  }
  assert.equal(ready?.state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("pause before prepared sends no grant and both processes are reaped", async() => {
  const home = await freshHome()
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    TTT_TEST_DAEMON_FAULT: "pause-prepared", TTT_TEST_DAEMON_TRACE: trace,
  }), 8000)
  assert.equal(started.code, 4, started.stderr)
  const text = await readFile(trace, "utf8")
  assert.equal(text.includes("\"event\":\"grant\""), false, text)
  const rows = text.trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string })
  const candidate = rows.find((row) => row.event === "process-start" && row.mode === "--ttt-candidate")
  const guardian = rows.find((row) => row.event === "process-start" && row.mode === "--ttt-guardian")
  assert.ok(candidate && guardian)
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    const text = await readFile(trace, "utf8")
    const guardianExit = text.includes(`"event":"process-exit","pid":${guardian.pid}`)
    if (guardianExit) break
    await sleep(25)
  }
  const before = await readFile(trace, "utf8")
  assert.equal(before.includes("\"event\":\"grant\""), false, before)
  assert.match(before, new RegExp(`"event":"process-exit","pid":${guardian.pid}[^\\n]*"code":1`))
  try { process.kill(candidate.pid, "SIGCONT") } catch { /* queued SIGKILL already reaped it */ }
  const gone = Date.now() + 2000
  while (Date.now() < gone && await identity(candidate.pid)) await sleep(25)
  assert.equal(await identity(candidate.pid), undefined, await readFile(trace, "utf8"))
  assert.equal((await readFile(trace, "utf8")).includes("\"event\":\"grant\""), false)
  assert.notEqual(probeOwnership(home), "held")
})

test("cleanup reaps a live owner before the home disappears", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  await remember()
  const owners = [...seen.entries()].filter(([, value]) => value.mode === "--ttt-candidate" && value.home === home)
  assert.equal(owners.length, 1)
  assert.equal(probeOwnership(home), "held")
  await stopOwned()
  // A killed owner may linger briefly as a zombie (empty cmdline) until its parent reaps it; it runs no code.
  const alive = async(pid: number): Promise<boolean> => ((await identity(pid))?.cmd ?? "") !== ""
  for (const [pid] of owners) {
    const gone = Date.now() + 1000
    while (await alive(pid) && Date.now() < gone) await sleep(25)
    assert.equal(await alive(pid), false, `owner ${pid} still running`)
  }
  await released(home)
})

test("bad control frames leave the owner ready", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const cases: [Buffer, string | null, boolean][] = [
    [Buffer.from([0xc3, 0x28, 10]), "INVALID_UTF8", true],
    [Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "status", extra: true })}\n`), "INVALID_CONTROL", false],
    [Buffer.concat([Buffer.alloc(64 * 1024, 0x61), Buffer.from("\n")]), "INVALID_REQUEST", true],
    // An incomplete frame below the request limit is closed by the 5 s partial-frame deadline, silently.
    [Buffer.alloc(64 * 1024 + 1, 0x62), null, true],
  ]
  for (const [frame, code, closed] of cases) {
    const reply = await exchange(home, frame)
    assert.equal(reply.closed, closed, String(code))
    if (code === null) assert.equal(reply.text, "")
    else {
      const parsed = firstFrame(reply.text)
      assert.equal(parsed["code"], code)
      if (closed) assert.equal(parsed["callId"], null)
    }
  }
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("stop is allowed when the api range is 2..2", async() => {
  const home = await freshHome()
  await canonicalHome(home, true)
  const release = acquireOwnership(home)
  release()
  const close = await fakeStatus(home, { min: 1, max: 1 }, { min: 2, max: 2 }, randomUUID())
  const stopped = await finished(launch(home, ["daemon", "stop"]), 12_000)
  assert.equal(stopped.code, 0, stopped.stderr)
  await close()
})

test("missing home status and stop create nothing", async() => {
  const root = await freshHome()
  const home = join(root, "absent")
  const status = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(status.code, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).state, "stopped")
  const stopped = await finished(launch(home, ["daemon", "stop"]), 2000)
  assert.equal(stopped.code, 0, stopped.stderr)
  await assert.rejects(lstat(home))
})

test("stop with the previous instance id is stale and the new owner stays", async() => {
  const home = await freshHome()
  const first = await finished(launch(home, ["daemon", "start"]), 8000)
  const oldId = statusOf(first.stdout).instanceId
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
  const second = await finished(launch(home, ["daemon", "start"]), 8000)
  const current = statusOf(second.stdout).instanceId
  assert.notEqual(current, oldId)
  const stale = await exchange(home, Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "stop", instanceId: oldId })}\n`))
  assert.equal(firstFrame(stale.text)["code"], "STALE_INSTANCE")
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).instanceId, current)
  assert.equal(statusOf(still.stdout).state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

/** Seeds one session and two teammates so the daemon admits application frames. */
function seeded(home: string, revision: string): void {
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  const stamp = "2026-10-23T12:00:00.000Z"
  const session = "00000000-0000-4000-8000-000000000001"
  db.exec(`insert into sessions values ('${session}','Alpha','alpha','${stamp}');
    insert into teammates values ('00000000-0000-4000-8000-000000000002','${session}','Alice','alice','tmux','${stamp}'),
      ('00000000-0000-4000-8000-000000000003','${session}','Bob','bob','tmux','${stamp}')`)
  db.close()
  assert.match(revision, /^[0-9a-f]{64}$/)
}

type Seeded = { home: string; incarnation: string; configRevision: string }
/** Starts a daemon over a seeded store and publishes the typed values an application frame needs. */
async function applicationDaemon(): Promise<Seeded> {
  const home = await freshHome()
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const status = JSON.parse(started.stdout) as { state: string; configRevision: string; application: { incarnation: string } }
  assert.equal(status.state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(home)
  seeded(home, status.configRevision)
  const again = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(again.code, 0, again.stderr)
  const ready = JSON.parse(again.stdout) as { state: string; configRevision: string; application: { incarnation: string } }
  assert.equal(ready.state, "ready")
  assert.ok(trace.endsWith(".jsonl"))
  return { home, incarnation: ready.application.incarnation, configRevision: ready.configRevision }
}
function mutation(store: Seeded, body: string, requestId = randomUUID()): Record<string, unknown> {
  return { v: 1, callId: randomUUID(), inputVersion: 1, resultVersion: 1, requestId, incarnation: store.incarnation, configRevision: store.configRevision,
    caller: { mode: "explicit" }, op: "send", input: { actor: { sessionId: "00000000-0000-4000-8000-000000000001", teammateId: "00000000-0000-4000-8000-000000000002" },
      targets: [{ sessionId: "00000000-0000-4000-8000-000000000001", teammateId: "00000000-0000-4000-8000-000000000003" }], body, subject: null,
      priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
}
function control(callId: string, op: "status" | "stop", instanceId?: string): Record<string, unknown> {
  return op === "status" ? { v: 1, callId, op } : { v: 1, callId, op, instanceId }
}

test("status answers on the writer's own socket and on a fresh socket while that writer is paused", async() => {
  const store = await applicationDaemon()
  const held = new DatabaseSync(join(store.home, "ttt.sqlite"))
  held.exec("BEGIN IMMEDIATE")
  const writer = peer(store.home)
  const queued = mutation(store, "queued behind the lock")
  writer.send(queued)
  await sleep(250)
  writer.send(control(randomUUID(), "status"))
  const own = await writer.next()
  assert.equal(own["kind"], "status", JSON.stringify(own))
  assert.equal(own["state"], "ready")
  const fresh = await exchange(store.home, Buffer.from(`${JSON.stringify(control(randomUUID(), "status"))}\n`))
  assert.equal(firstFrame(fresh.text)["state"], "ready")
  assert.equal(fresh.closed, false)
  held.exec("COMMIT")
  held.close()
  const committed = await writer.next()
  assert.equal(committed["callId"], queued["callId"])
  assert.equal(committed["outcome"], "committed")
  writer.destroy()
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

test("a duplicate call id closes that connection and leaves the owner ready", async() => {
  const store = await applicationDaemon()
  const conn = peer(store.home)
  const callId = randomUUID()
  conn.send({ ...mutation(store, "first"), callId })
  conn.send({ ...mutation(store, "second"), callId })
  const refusal = await conn.next()
  assert.equal(refusal["code"], "INVALID_REQUEST")
  assert.equal(refusal["callId"], null)
  await conn.closed
  const still = await finished(launch(store.home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).state, "ready")
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

test("an incomplete frame past the request limit is refused, and a disconnected writer still commits", async() => {
  const store = await applicationDaemon()
  const oversized = await exchange(store.home, Buffer.alloc(6 * 1_048_576 + 65_536 + 1, 0x20))
  assert.equal(oversized.closed, true)
  assert.equal(firstFrame(oversized.text)["code"], "FRAME_TOO_LARGE")
  assert.equal(firstFrame(oversized.text)["callId"], null)

  const held = new DatabaseSync(join(store.home, "ttt.sqlite"))
  held.exec("BEGIN IMMEDIATE")
  const request = mutation(store, "admitted then disconnected")
  const requestId = request["requestId"] as string
  const writer = peer(store.home)
  writer.send(request)
  await sleep(250)
  writer.destroy()
  held.exec("COMMIT")
  held.close()

  const reader = peer(store.home)
  const deadline = Date.now() + 8000
  let outcome: Record<string, unknown>
  do {
    await sleep(100)
    reader.send({ v: 1, callId: randomUUID(), incarnation: store.incarnation, op: "result", input: { requestId } })
    outcome = await reader.next()
  } while (outcome["kind"] === "missing" && Date.now() < deadline)
  assert.equal(outcome["outcome"], "observed")
  assert.equal(((outcome["result"] as { data: { message: { messageId: string } } }).data.message.messageId).length > 0, true)
  reader.destroy()
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

test("the ninth outstanding job on one connection is refused as busy and the socket stays open", async() => {
  const store = await applicationDaemon()
  const held = new DatabaseSync(join(store.home, "ttt.sqlite"))
  held.exec("BEGIN IMMEDIATE")
  const writer = peer(store.home)
  for (let index = 0; index < 8; index += 1) writer.send(mutation(store, `queued ${index}`))
  await sleep(400)
  writer.send(control(randomUUID(), "status"))
  const answered = await writer.next()
  assert.equal(answered["kind"], "status", JSON.stringify(answered))
  const ninth = randomUUID()
  writer.send(mutation(store, "ninth", ninth))
  const refused = await writer.next()
  assert.equal(refused["code"], "BUSY")
  assert.equal(refused["requestId"], ninth)
  held.exec("COMMIT")
  held.close()
  const seen = new Set<unknown>()
  for (let index = 0; index < 8; index += 1) {
    const frame = await writer.next()
    assert.equal(frame["outcome"], "committed")
    seen.add(frame["callId"])
  }
  assert.equal(seen.size, 8)
  writer.destroy()
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

test("a running owner keeps its config revision while a changed config refuses new admission and still replays the original", async() => {
  const store = await applicationDaemon()
  const client = peer(store.home)
  const original = mutation(store, "committed under the first config")
  client.send(original)
  const committed = await client.next()
  assert.equal(committed["outcome"], "committed")
  assert.equal(committed["requestId"], original["requestId"])
  await writeFile(join(store.home, "config.jsonc"), "{ \"notifySeconds\": 45 }\n")
  const changed = await daemonSettings({ ...process.env, TTT_HOME: store.home })
  assert.notEqual(changed.configRevision, store.configRevision)
  const reported = firstFrame((await exchange(store.home, Buffer.from(`${JSON.stringify(control(randomUUID(), "status"))}\n`))).text)
  assert.equal(reported["configRevision"], store.configRevision)
  const refused = randomUUID()
  const stale: Record<string, unknown> = { ...mutation(store, "new admission", refused), configRevision: changed.configRevision }
  client.send(stale)
  const rejection = await client.next()
  assert.equal(rejection["code"], "CONFIG_REVISION_MISMATCH")
  assert.equal(rejection["requestId"], refused)
  assert.equal(rejection["callId"], stale["callId"])
  const absent = { v: 1, callId: randomUUID(), incarnation: store.incarnation, op: "result", input: { requestId: refused } }
  client.send(absent)
  assert.equal((await client.next())["kind"], "missing")
  client.send({ ...original, callId: randomUUID() })
  const replayed = await client.next()
  assert.equal(replayed["outcome"], "replay")
  assert.deepEqual(replayed["result"], committed["result"])
  const lookup = { v: 1, callId: randomUUID(), incarnation: store.incarnation, op: "result", input: { requestId: original["requestId"] } }
  client.send(lookup)
  const observed = await client.next()
  assert.equal(observed["outcome"], "observed")
  assert.deepEqual(observed["result"], committed["result"])
  client.destroy()
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

test("a paused consumer still receives one complete body stream while control answers", async() => {
  const store = await applicationDaemon()
  const body = "x".repeat(8 * 1_048_576 + 1)
  const sha256 = createHash("sha256").update(body).digest("hex")
  const sender = peer(store.home)
  sender.send(mutation(store, "oversized body holder"))
  const acknowledged = await sender.next()
  assert.equal(acknowledged["outcome"], "committed")
  const result = acknowledged["result"] as { data: { message: { messageId: string } } }
  const messageId = result.data.message.messageId
  sender.destroy()
  const db = new DatabaseSync(join(store.home, "ttt.sqlite"))
  db.prepare("update messages set body = ?, body_bytes = ?, body_sha256 = ?, source_meta = '{}' where id = ?")
    .run(body, Buffer.byteLength(body), sha256, messageId)
  db.close()

  const socket = createConnection(socketPath(store.home))
  socket.setEncoding("utf8")
  const callId = randomUUID()
  socket.write(`${JSON.stringify({ v: 1, queryVersion: 1, callId, incarnation: store.incarnation, op: "peek",
    input: { actor: { sessionId: "00000000-0000-4000-8000-000000000001", teammateId: "00000000-0000-4000-8000-000000000003" },
      max: 10, latest: false, only: [messageId], from: null, headersOnly: false, after: null } })}\n`)
  const statusCall = randomUUID()
  socket.write(`${JSON.stringify(control(statusCall, "status"))}\n`)
  // Read nothing for a moment: the body stream cannot flush, so the answer queue must keep its order.
  socket.pause()
  await sleep(500)
  const bytes: number[] = []
  let offset = 0
  const state = { ended: false, answered: false }
  let text = ""
  socket.on("data", (chunk: string) => {
    text += chunk
    for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n")) {
      const frame = JSON.parse(text.slice(0, newline)) as Record<string, unknown>
      text = text.slice(newline + 1)
      if (frame["callId"] === statusCall && frame["kind"] === "status") state.answered = true
      if (frame["callId"] !== callId) continue
      if (frame["kind"] === "result-chunk") {
        assert.equal(frame["messageId"], messageId)
        assert.equal(frame["offset"], offset, "chunk offsets stay contiguous")
        const chunkBytes = Buffer.from(frame["data"] as string, "base64")
        bytes.push(...chunkBytes)
        offset += chunkBytes.length
      }
      if (frame["kind"] === "result-end") state.ended = true
    }
  })
  socket.resume()
  const deadline = Date.now() + 20_000
  while ((!state.ended || !state.answered) && Date.now() < deadline) await sleep(50)
  socket.destroy()
  assert.equal(state.ended, true, "body stream ended")
  assert.equal(state.answered, true, "control answered on the same socket")
  assert.equal(offset, Buffer.byteLength(body))
  assert.equal(createHash("sha256").update(Buffer.from(bytes)).digest("hex"), sha256)
  await finished(launch(store.home, ["daemon", "stop"]), 12_000)
  await ownershipReleased(store.home)
})

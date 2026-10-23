/**
 * Daemon lifecycle against the real source entry. The daemon must not inherit this test runner:
 * start/guardian copy process.execArgv, and a node:test flag would spawn another test process.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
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
  await writeFile(join(home, "settings.jsonc"), "{ not json")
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
  const stale = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(join(home, "run", "ttt.sock"))
    let buffer = ""
    socket.once("error", reject)
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => { buffer += chunk })
    socket.once("end", () => { resolve(buffer) })
    socket.write(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "stop", instanceId: "00000000-0000-4000-8000-000000000000" })}\n`)
  })
  assert.match(stale, /STALE_INSTANCE/)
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
  await writeFile(join(home, "settings.jsonc"), "{\"notifySeconds\":9}\n")
  const changed = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(changed.code, 0, changed.stderr)
  assert.notEqual(statusOf(changed.stdout).configRevision, revision)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

const PRELOAD = new URL("../../../.orchestrator/scripts/verification/foundation-store/daemon-preload.mjs", import.meta.url).pathname
const TRACE_DIR = new URL("../../../.orchestrator/tmp/task-14/", import.meta.url).pathname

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
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, TTT_TEST_DAEMON_FAULT: "kill-writer",
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const lines = () => readFile(trace, "utf8").then((text) => text.trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string }))
  const candidate = (await lines()).find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")
  assert.ok(candidate)
  process.kill(candidate.pid, "SIGUSR2")
  const deadline = Date.now() + 8000
  while (probeOwnership(home) === "held" && Date.now() < deadline) await sleep(25)
  assert.equal(probeOwnership(home), "available")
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

function fakeStatus(home: string, control: { min: number; max: number }, api: { min: number; max: number }): Promise<() => Promise<void>> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let buffer = Buffer.alloc(0)
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        const newline = buffer.indexOf(10)
        if (newline < 0) return
        const request = JSON.parse(buffer.subarray(0, newline).toString()) as { callId: string }
        socket.end(`${JSON.stringify({
          v: 1, callId: request.callId, kind: "status", home, instanceId: randomUUID(), packageVersion: "0.2.0",
          configRevision: "ab".repeat(32), control, api, state: "ready",
          application: { kind: "unavailable", code: "STARTING" },
        })}\n`)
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
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, TTT_TEST_DAEMON_FAULT: "kill-reader",
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string })
  const candidate = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")
  assert.ok(candidate)
  process.kill(candidate.pid, "SIGUSR2")
  const deadline = Date.now() + 8000
  while (probeOwnership(home) === "held" && Date.now() < deadline) await sleep(25)
  assert.equal(probeOwnership(home), "available")
  const restarted = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(restarted.code, 0, restarted.stderr)
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

test("delayed reader close still stops within the shutdown deadline", async() => {
  const home = await freshHome()
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace, TTT_TEST_DAEMON_FAULT: "delay-reader-close",
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string })
  const candidate = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")
  assert.ok(candidate)
  const stopping = finished(launch(home, ["daemon", "stop"]), 12_000)
  const seen = Date.now() + 4000
  while (Date.now() < seen) {
    const text = await readFile(trace, "utf8")
    if (text.includes("worker-close-blocked")) break
    await sleep(25)
  }
  assert.match(await readFile(trace, "utf8"), /worker-close-blocked/)
  assert.equal(probeOwnership(home), "held")
  process.kill(candidate.pid, "SIGUSR1")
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
  const trace = await tracePath()
  const started = await finished(launch(home, ["daemon", "start"], {
    NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace,
  }), 8000)
  assert.equal(started.code, 0, started.stderr)
  const lines = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { event: string; pid: number; mode?: string })
  const candidate = lines.find((line) => line.event === "process-start" && line.mode === "--ttt-candidate")
  assert.ok(candidate)
  process.kill(candidate.pid, "SIGSTOP")
  try {
    assert.equal(probeOwnership(home), "held")
    const raced = await finished(launch(home, ["daemon", "start"]), 8000)
    assert.notEqual(raced.code, 0, raced.stdout)
  } finally { process.kill(candidate.pid, "SIGCONT") }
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
  for (const [pid] of owners) assert.equal(await identity(pid), undefined)
  await released(home)
})

test("bad control frames leave the owner ready", async() => {
  const home = await freshHome()
  const started = await finished(launch(home, ["daemon", "start"]), 8000)
  assert.equal(started.code, 0, started.stderr)
  const frames = [
    Buffer.from([0xc3, 0x28, 10]),
    Buffer.from(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "status", extra: true })}\n`),
    Buffer.concat([Buffer.alloc(64 * 1024, 0x61), Buffer.from("\n")]),
    Buffer.alloc(64 * 1024 + 1, 0x62),
  ]
  for (const frame of frames) {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(socketPath(home))
      let buffer = Buffer.alloc(0)
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("control frame timed out")) }, 2000)
      const done = (): void => { clearTimeout(timer); resolve() }
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.includes("INVALID_CONTROL")) done()
      })
      socket.once("close", done)
      socket.once("error", done)
      socket.write(frame)
    })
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
  const instanceId = randomUUID()
  const close = await new Promise<() => Promise<void>>((resolve, reject) => {
    const server = createServer((socket) => {
      let buffer = Buffer.alloc(0)
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        const newline = buffer.indexOf(10)
        if (newline < 0) return
        const request = JSON.parse(buffer.subarray(0, newline).toString()) as { callId: string; op: string }
        const body = request.op === "stop"
          ? { v: 1, callId: request.callId, kind: "stop", instanceId, state: "draining" }
          : { v: 1, callId: request.callId, kind: "status", home, instanceId, packageVersion: "0.2.0",
            configRevision: "ab".repeat(32), control: { min: 1, max: 1 }, api: { min: 2, max: 2 }, state: "ready",
            application: { kind: "unavailable", code: "STARTING" } }
        socket.end(`${JSON.stringify(body)}\n`)
      })
    })
    server.once("error", reject)
    server.listen(socketPath(home), () => { resolve(() => new Promise((done) => { server.close(() => { done() }) })) })
  })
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
  const stale = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath(home))
    let buffer = ""
    socket.setEncoding("utf8")
    socket.once("error", reject)
    socket.on("data", (chunk: string) => { buffer += chunk })
    socket.once("end", () => { resolve(buffer) })
    socket.write(`${JSON.stringify({ v: 1, callId: randomUUID(), op: "stop", instanceId: oldId })}\n`)
  })
  assert.match(stale, /STALE_INSTANCE/)
  const still = await finished(launch(home, ["daemon", "status"]), 2000)
  assert.equal(statusOf(still.stdout).instanceId, current)
  assert.equal(statusOf(still.stdout).state, "ready")
  await finished(launch(home, ["daemon", "stop"]), 12_000)
  await released(home)
})

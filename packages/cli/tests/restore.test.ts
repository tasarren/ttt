/**
 * ACC-31 through the real CLI: maintenance excludes the daemon, an interrupted restore keeps two competing
 * starters unavailable, and explicit resume publishes a new incarnation before intake.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

import { inspectStore, openWriter } from "@ttt/board"
import { RestoreStep, restoreStore } from "@ttt/migrations"
import { probeOwnership } from "../src/daemon/ownership.ts"

const run = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const PRELOAD = new URL("../../../.orchestrator/scripts/verification/foundation-store/daemon-preload.mjs", import.meta.url).pathname
const TRACE_DIR = new URL("../../../.orchestrator/tmp/task-28/", import.meta.url).pathname
const LIMIT = { timeout: 120_000 }

type Home = { home: string; ttt: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> }

function alive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }
function hash(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex") }

/** A store with history plus teardown that stops the daemon and proves every owner process exited. */
async function home(t: TestContext): Promise<Home> {
  await mkdir(TRACE_DIR, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), "ttt-restore-cli-"))
  openWriter(join(dir, "ttt.sqlite")).close()
  const trace = join(TRACE_DIR, `trace-${randomUUID()}.jsonl`)
  const env = { ...process.env, TTT_HOME: dir, NODE_OPTIONS: `--import ${PRELOAD}`, TTT_TEST_DAEMON_TRACE: trace }
  const ttt = async(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    try { return { code: 0, ...await run(process.execPath, [BIN, ...args], { env, timeout: 30_000 }) } } catch(error) {
      const failed = error as { code?: unknown; stdout?: string; stderr?: string }
      return { code: typeof failed.code === "number" ? failed.code : -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }
    }
  }
  t.after(async() => {
    await ttt("daemon", "stop")
    const text = await readFile(trace, "utf8").catch(() => "")
    const owners = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event: string; mode?: string; pid: number })
      .filter((row) => row.event === "process-start" && row.mode?.startsWith("--ttt-") === true)
    const deadline = Date.now() + 5000
    while ((probeOwnership(dir) === "held" || owners.some((row) => alive(row.pid))) && Date.now() < deadline) await sleep(25)
    assert.notEqual(probeOwnership(dir), "held", `ownership still held; home kept: ${dir}`)
    for (const row of owners) assert.equal(alive(row.pid), false, `daemon process ${row.pid} still present; home kept: ${dir}`)
    await rm(dir, { recursive: true, force: true })
    await rm(`${dir}-snap`, { recursive: true, force: true })
  })
  return { home: dir, ttt }
}

function status(stdout: string): { state: string; instanceId: string; application: { kind: string; code?: string; incarnation?: string } } {
  return JSON.parse(stdout) as { state: string; instanceId: string; application: { kind: string; code?: string; incarnation?: string } }
}

test("db maintenance refuses a running daemon and restores under a new incarnation", LIMIT, async(t) => {
  const { home: dir, ttt } = await home(t)
  const store = join(dir, "ttt.sqlite")
  const before = inspectStore(store).incarnation
  const started = await ttt("daemon", "start")
  assert.equal(started.code, 0, started.stderr)
  const busy = await ttt("db", "backup", `${dir}-snap`)
  assert.equal(busy.code, 4)
  assert.match(busy.stderr, /run ttt daemon stop first/)
  assert.equal((await ttt("daemon", "stop")).code, 0)
  const backup = await ttt("db", "backup", `${dir}-snap`)
  assert.equal(backup.code, 0, backup.stderr)
  assert.equal((JSON.parse(backup.stdout) as { incarnation: string }).incarnation, before)
  const restored = await ttt("db", "restore", `${dir}-snap`)
  assert.equal(restored.code, 0, restored.stderr)
  const result = JSON.parse(restored.stdout) as { outcome: string; incarnation: string; original: string }
  assert.equal(result.outcome, "restored")
  assert.notEqual(result.incarnation, before)
  assert.equal(inspectStore(result.original).incarnation, before)
  const after = await ttt("daemon", "start")
  assert.equal(after.code, 0, after.stderr)
  assert.equal(status(after.stdout).application.incarnation, result.incarnation)
})

test("an interrupted restore keeps two competing starters unavailable until explicit resume", LIMIT, async(t) => {
  const { home: dir, ttt } = await home(t)
  const store = join(dir, "ttt.sqlite")
  const before = inspectStore(store).incarnation
  assert.equal((await ttt("db", "backup", `${dir}-snap`)).code, 0)
  const envelope = join(dir, "recovery", before, `${randomUUID()}.json`)
  await mkdir(join(dir, "recovery", before), { recursive: true, mode: 0o700 })
  await writeFile(envelope, "{}", { mode: 0o600 })
  // Each lock acquisition flips owner.db's row, so its file identity is the protected property.
  const owner = (): string => { const s = statSync(join(dir, "run", "owner.db")); return `${String(s.dev)}:${String(s.ino)}` }
  const kept = [hash(envelope), owner()]
  // Stop after the replacement is installed but before its phase is recorded.
  assert.throws(() => restoreStore({ home: dir, backup: `${dir}-snap`, interrupt: (step) => {
    if (step === RestoreStep.ReplacementInstalled) throw new Error("interrupted")
  } }), /interrupted/)
  const installed = inspectStore(store).incarnation
  assert.notEqual(installed, before)
  const racers = await Promise.all([ttt("daemon", "start"), ttt("daemon", "start")])
  for (const racer of racers) {
    assert.equal(racer.code, 0, racer.stderr)
    assert.equal(status(racer.stdout).state, "unavailable")
    assert.equal(status(racer.stdout).application.code, "RESTORE_REQUIRED")
  }
  assert.equal(new Set(racers.map((racer) => status(racer.stdout).instanceId)).size, 1, "one owner")
  assert.equal((await ttt("db", "restore", "--resume")).code, 4, "maintenance waits for the daemon to stop")
  assert.equal((await ttt("daemon", "stop")).code, 0)
  const resumed = await ttt("db", "restore", "--resume")
  assert.equal(resumed.code, 0, resumed.stderr)
  assert.equal((JSON.parse(resumed.stdout) as { incarnation: string }).incarnation, installed)
  assert.deepEqual([hash(envelope), owner()], kept)
  const ready = await ttt("daemon", "start")
  assert.equal(status(ready.stdout).application.incarnation, installed)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "vitest"

import { inspectStore } from "@ttt/board"
import { RestoreStep, restoreStore } from "@ttt/migrations"
import { dispose, seededHome, status, ttt } from "./fixtures/daemon.ts"
import type { Run } from "./fixtures/daemon.ts"

test("restore publishes a new incarnation; an interrupted restore keeps starters unavailable until explicit resume", async() => {
  const { home, incarnation: before } = await seededHome()
  const snap = `${home}-snap`
  try {
    assert.equal(status(await ttt(home, "daemon", "start")).application.incarnation, before)
    const busy = await ttt(home, "db", "backup", snap)
    assert.equal(busy.code, 4)
    assert.match(busy.stderr, /run ttt daemon stop first/)
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    assert.equal((await ttt(home, "db", "backup", snap)).code, 0)
    const restored = await ttt(home, "db", "restore", snap)
    assert.equal(restored.code, 0, restored.stderr)
    const first = JSON.parse(restored.stdout) as { outcome: string; incarnation: string; original: string }
    assert.equal(first.outcome, "restored")
    assert.notEqual(first.incarnation, before)
    assert.equal(inspectStore(first.original).incarnation, before)

    const envelope = join(home, "recovery", first.incarnation, `${randomUUID()}.json`)
    await mkdir(join(home, "recovery", first.incarnation), { recursive: true, mode: 0o700 })
    await writeFile(envelope, "{}", { mode: 0o600 })
    assert.throws(() => restoreStore({ home, backup: snap, interrupt: (step) => {
      if (step === RestoreStep.ReplacementInstalled) throw new Error("interrupted")
    } }), /interrupted/)
    const installed = inspectStore(join(home, "ttt.sqlite")).incarnation
    assert.notEqual(installed, first.incarnation)
    // ponytail: a loaded CI host can outlast the 5 s start budget of source-mode starters (TASK-19 tmux 3.8 run).
    // A timed-out starter is an honest exit 4; its retry still meets the one owner or races a fresh one.
    const start = async(): Promise<Run> => {
      const run = await ttt(home, "daemon", "start")
      return /startup unresolved/.test(run.stderr) ? ttt(home, "daemon", "start") : run
    }
    const racers = (await Promise.all([start(), start()])).map(status)
    for (const racer of racers) assert.deepEqual([racer.state, racer.application.code], ["unavailable", "RESTORE_REQUIRED"])
    assert.equal(new Set(racers.map((racer) => racer.instanceId)).size, 1, "one owner")
    assert.equal((await ttt(home, "db", "restore", "--resume")).code, 4, "maintenance waits for the daemon to stop")
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    const resumed = await ttt(home, "db", "restore", "--resume")
    assert.equal(resumed.code, 0, resumed.stderr)
    assert.equal((JSON.parse(resumed.stdout) as { incarnation: string }).incarnation, installed)
    assert.equal(await readFile(envelope, "utf8"), "{}", "pending files survive")
    assert.equal(status(await ttt(home, "daemon", "start")).application.incarnation, installed)
  } finally {
    await dispose(home)
    await rm(snap, { recursive: true, force: true })
  }
})

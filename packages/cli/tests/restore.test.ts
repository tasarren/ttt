import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "vitest"

import { inspectStore } from "@ttt/board"
import { RestoreStep, restoreStore } from "@ttt/migrations"
import { dispose, seededHome, status, ttt } from "./fixtures/daemon.ts"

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
    const racers = (await Promise.all([ttt(home, "daemon", "start"), ttt(home, "daemon", "start")])).map(status)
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

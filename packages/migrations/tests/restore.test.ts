import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { inspectStore, openWriter } from "@ttt/board"

import { backupStore } from "../src/backup.ts"
import { RestoreStep, restorePath, restoreStore, resumeRestore } from "../src/restore.ts"
import type { RestoreResult } from "../src/restore.ts"

const NOW = "2026-11-10T12:00:00.000Z"

// Child mode: restore, and SIGKILL this process at the named durable step.
if (process.env["TTT_TEST_RESTORE"] !== undefined) {
  const { home, backup, step } = JSON.parse(process.env["TTT_TEST_RESTORE"]) as { home: string; backup: string; step: RestoreStep }
  restoreStore({ home, backup, interrupt: (at) => { if (at === step) process.kill(process.pid, "SIGKILL") } })
  process.exit(3)
}

const scratch = await mkdtemp(join(tmpdir(), "ttt-restore-"))
after(async() => { await rm(scratch, { recursive: true, force: true }) })

function sessions(path: string): string[] {
  // Immutable: an ordinary read-only open of a WAL store would create sidecars and change the oracle.
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true })
  try { return db.prepare("select name from sessions order by name").all().map((row) => String(row["name"])) } finally { db.close() }
}

function addSession(path: string, id: string, name: string): void {
  const db = new DatabaseSync(path)
  try { db.prepare("insert into sessions values (?, ?, ?, ?)").run(id, name, name.toLowerCase(), NOW) } finally { db.close() }
}

function hash(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex") }

/** A home whose store has history newer than its backup, plus a pending envelope and owner.db. */
async function scenario(): Promise<{ home: string; backup: string; before: string; envelope: string; owner: string }> {
  const home = await mkdtemp(join(scratch, "home-"))
  const store = join(home, "ttt.sqlite")
  openWriter(store).close()
  addSession(store, "00000000-0000-4000-8000-000000000001", "Old")
  const backup = join(home, "..", `${home.split("/").at(-1) ?? ""}-snap`)
  backupStore({ databasePath: store, target: backup, now: NOW })
  addSession(store, "00000000-0000-4000-8000-000000000002", "Newer")
  const before = inspectStore(store).incarnation
  const envelope = join(home, "recovery", before, "00000000-0000-4000-8000-0000000000aa.json")
  await mkdir(join(home, "recovery", before), { recursive: true })
  await writeFile(envelope, "{\"pending\":true}")
  const owner = join(home, "run", "owner.db")
  await mkdir(join(home, "run"))
  await writeFile(owner, "owner")
  return { home, backup, before, envelope, owner }
}

function restored(home: string, result: RestoreResult, before: string): void {
  assert.equal(result.outcome, "restored")
  const store = join(home, "ttt.sqlite")
  assert.deepEqual(sessions(store), ["Old"])
  const now = inspectStore(store).incarnation
  assert.equal(now, result.incarnation)
  assert.notEqual(now, before)
  assert.ok(result.original !== null && existsSync(result.original))
  assert.deepEqual(sessions(result.original), ["Newer", "Old"], "the replaced history is kept")
  assert.equal(existsSync(restorePath(home)), false)
}

test("restore installs the snapshot under a new incarnation and keeps pending files, owner.db and the original", async() => {
  const { home, backup, before, envelope, owner } = await scenario()
  const kept = [hash(envelope), hash(owner)]
  restored(home, restoreStore({ home, backup }), before)
  assert.deepEqual([hash(envelope), hash(owner)], kept)
  assert.throws(() => resumeRestore(home), /no interrupted restore/)
})

test("restore refuses a bad backup and an existing record without changing the store", async() => {
  const { home, backup } = await scenario()
  const store = join(home, "ttt.sqlite")
  const original = hash(store)
  await rm(join(backup, "manifest.json"))
  assert.throws(() => restoreStore({ home, backup }), /incomplete/)
  await writeFile(restorePath(home), "not json")
  assert.throws(() => restoreStore({ home, backup }), /interrupted restore exists/)
  assert.throws(() => resumeRestore(home), /not JSON; nothing was changed/)
  assert.equal(hash(store), original)
  assert.deepEqual((await readdir(home)).sort(), ["recovery", "run", "ttt.sqlite"])
})

for (const [step, outcome] of [
  [RestoreStep.Prepared, "rolled-back"], [RestoreStep.OriginalMoved, "rolled-back"], [RestoreStep.OldMovedRecorded, "rolled-back"],
  [RestoreStep.ReplacementInstalled, "restored"], [RestoreStep.InstalledRecorded, "restored"],
] as const) {
  test(`SIGKILL at ${step} resumes to ${outcome}`, async() => {
    const { home, backup, before, envelope, owner } = await scenario()
    const kept = [hash(envelope), hash(owner)]
    const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname], {
      env: { ...process.env, TTT_TEST_RESTORE: JSON.stringify({ home, backup, step }) }, timeout: 60_000,
    })
    assert.equal(child.signal, "SIGKILL", child.stderr.toString())
    assert.ok(existsSync(restorePath(home)), "an interrupted restore leaves its record")
    if (outcome === "rolled-back") {
      // A kill inside replaceIncarnation can leave the staged copy's sidecars; rollback removes them.
      const { staged } = JSON.parse(readFileSync(restorePath(home), "utf8")) as { staged: string }
      for (const suffix of ["-wal", "-shm"]) writeFileSync(join(home, `${staged}${suffix}`), "leftover")
    }
    const result = resumeRestore(home)
    if (outcome === "restored") restored(home, result, before)
    else {
      assert.deepEqual(result, { outcome: "rolled-back", incarnation: before, original: null })
      assert.equal(inspectStore(join(home, "ttt.sqlite")).incarnation, before)
      assert.deepEqual(sessions(join(home, "ttt.sqlite")), ["Newer", "Old"])
      assert.deepEqual((await readdir(home)).sort(), ["recovery", "run", "ttt.sqlite"])
    }
    assert.deepEqual([hash(envelope), hash(owner)], kept)
  })
}

test("resume refuses a state the record cannot explain", async() => {
  const { home, backup } = await scenario()
  const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname], {
    env: { ...process.env, TTT_TEST_RESTORE: JSON.stringify({ home, backup, step: RestoreStep.OriginalMoved }) }, timeout: 60_000,
  })
  assert.equal(child.signal, "SIGKILL")
  const aside = (await readdir(home)).find((name) => name.startsWith("ttt.sqlite.before-restore-"))
  assert.ok(aside !== undefined)
  await rm(join(home, aside))
  assert.throws(() => resumeRestore(home), /original store is missing; nothing was changed/)
  assert.ok(existsSync(restorePath(home)))
})

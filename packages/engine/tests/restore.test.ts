import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { afterAll, test } from "vitest"
import { SCHEMA_VERSION, inspectStore, openWriter } from "../src/index.ts"

import { backupStore, verifyBackup } from "../src/backup.ts"
import { RestoreStep, restoreStore, resumeRestore } from "../src/restore.ts"

const NOW = "2026-11-10T12:00:00.000Z"
const id = (n: number): string => `00000000-0000-4000-8000-00000000000${String(n)}`
const child = process.env["TTT_TEST_CHILD"]
if (child !== undefined) {
  const { store, home, backup, step } = JSON.parse(child) as { store?: string; home: string; backup: string; step: RestoreStep }
  if (store !== undefined) {
    // Commit one row in WAL mode, then die without closing so the commit lives only in `-wal`.
    openWriter(store).close()
    const db = new DatabaseSync(store)
    db.exec("pragma wal_autocheckpoint = 0")
    db.prepare("insert into sessions values (?, 'Old', 'old', ?)").run(id(1), NOW)
    process.kill(process.pid, "SIGKILL")
  }
  restoreStore({ home, backup, interrupt: (at) => { if (at === step) process.kill(process.pid, "SIGKILL") } })
  process.exit(3)
}

const scratch = await mkdtemp(join(tmpdir(), "ttt-restore-"))
afterAll(async() => { await rm(scratch, { recursive: true, force: true }) })
const hash = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")
const killed = (env: object): void => {
  const run = spawnSync(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, TTT_TEST_CHILD: JSON.stringify(env) }, timeout: 60_000 })
  assert.equal(run.signal, "SIGKILL", run.stderr.toString())
}
function sessions(path: string): string[] {
  // Immutable: a read-only open of a WAL store would create sidecars.
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true })
  try { return db.prepare("select name from sessions order by name").all().map((row) => String(row["name"])) } finally { db.close() }
}

const ROLLED_BACK: (RestoreStep | null)[] = [RestoreStep.Prepared, RestoreStep.OriginalMoved, RestoreStep.OldMovedRecorded]
for (const step of [null, ...Object.values(RestoreStep)]) {
  test(`ACC-31 WAL backup verifies, a mismatched manifest refuses, restore ${step ?? "direct"} keeps pending files`, async() => {
    const home = await mkdtemp(join(scratch, "home-"))
    const store = join(home, "ttt.sqlite")
    killed({ store })
    assert.ok(existsSync(`${store}-wal`), "the commit exists only in the WAL")
    const backup = `${home}-snap`
    const manifest = backupStore({ databasePath: store, target: backup, now: NOW })
    const copy = await readFile(join(backup, "ttt.sqlite"))
    assert.deepEqual([manifest.bytes, manifest.sha256, manifest.schemaVersion], [copy.length, createHash("sha256").update(copy).digest("hex"), SCHEMA_VERSION])
    assert.deepEqual(sessions(join(backup, "ttt.sqlite")), ["Old"])
    assert.equal(verifyBackup(backup).manifest.incarnation, manifest.incarnation)
    const edited = `${home}-edited`
    backupStore({ databasePath: store, target: edited, now: NOW })
    await writeFile(join(edited, "manifest.json"), (await readFile(join(edited, "manifest.json"), "utf8")).replace(manifest.incarnation, id(8)))
    assert.throws(() => restoreStore({ home, backup: edited }), /incarnation differs/)
    // The two backup-publication boundaries: a copy without its manifest, and a copy changed after it.
    await rm(join(edited, "manifest.json"))
    assert.throws(() => restoreStore({ home, backup: edited }), /backup is incomplete/)
    const corrupt = `${home}-corrupt`
    backupStore({ databasePath: store, target: corrupt, now: NOW })
    const bytes = await readFile(join(corrupt, "ttt.sqlite"))
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 0xff, bytes.length - 1)
    await writeFile(join(corrupt, "ttt.sqlite"), bytes)
    assert.throws(() => restoreStore({ home, backup: corrupt }), /differs from its manifest size or SHA-256/)
    assert.throws(() => restoreStore({ home, backup: `${home}-missing` }))
    const db = new DatabaseSync(store)
    db.prepare("insert into sessions values (?, 'Newer', 'newer', ?)").run(id(2), NOW)
    db.close()
    const before = inspectStore(store).incarnation
    const envelope = join(home, "recovery", before, `${id(9)}.json`)
    const owner = join(home, "run", "owner.db")
    for (const file of [envelope, owner]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, file) }
    const kept = [hash(envelope), hash(owner)]
    if (step !== null) killed({ home, backup, step })
    const result = step === null ? restoreStore({ home, backup }) : resumeRestore(home)
    assert.throws(() => resumeRestore(home), /no interrupted restore/)
    assert.deepEqual([hash(envelope), hash(owner)], kept)
    if (ROLLED_BACK.includes(step)) {
      assert.deepEqual(result, { outcome: "rolled-back", incarnation: before, original: null })
      assert.deepEqual(sessions(store), ["Newer", "Old"])
      return
    }
    assert.equal(result.outcome, "restored")
    assert.deepEqual(sessions(store), ["Old"])
    assert.ok(inspectStore(store).incarnation === result.incarnation && result.incarnation !== before)
    assert.deepEqual(sessions(result.original ?? ""), ["Newer", "Old"], "the replaced history is kept")
  })
}

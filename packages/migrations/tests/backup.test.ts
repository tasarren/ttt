import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { openWriter } from "@ttt/board"

import { backupStore, verifyBackup } from "../src/backup.ts"

const SESSION = "00000000-0000-4000-8000-000000000001"
const NOW = "2026-11-10T12:00:00.000Z"

// Child mode: commit one row in WAL mode, then die without closing, leaving the commit only in `-wal`.
if (process.env["TTT_TEST_WAL_STORE"] !== undefined) {
  openWriter(process.env["TTT_TEST_WAL_STORE"]).close()
  const db = new DatabaseSync(process.env["TTT_TEST_WAL_STORE"])
  db.exec("pragma wal_autocheckpoint = 0")
  db.prepare("insert into sessions values (?, 'Alpha', 'alpha', ?)").run(SESSION, NOW)
  process.kill(process.pid, "SIGKILL")
}

const scratch = await mkdtemp(join(tmpdir(), "ttt-backup-"))
after(async() => { await rm(scratch, { recursive: true, force: true }) })

function sessions(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return db.prepare("select id from sessions").all().length } finally { db.close() }
}

test("backup of a killed writer's WAL store holds the WAL commit and a matching manifest", async() => {
  const home = await mkdtemp(join(scratch, "home-"))
  const store = join(home, "ttt.sqlite")
  const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, TTT_TEST_WAL_STORE: store }, timeout: 30_000 })
  assert.equal(child.signal, "SIGKILL", child.stderr.toString())
  assert.ok(existsSync(`${store}-wal`), "the commit must exist only in the WAL")
  const target = join(scratch, "snap-wal")
  const manifest = backupStore({ databasePath: store, target, now: NOW })
  const bytes = await readFile(join(target, "ttt.sqlite"))
  assert.equal(manifest.bytes, bytes.length)
  assert.equal(manifest.sha256, createHash("sha256").update(bytes).digest("hex"))
  assert.equal(manifest.createdAt, NOW)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(sessions(join(target, "ttt.sqlite")), 1)
  assert.equal(verifyBackup(target).manifest.incarnation, manifest.incarnation)
  assert.equal(existsSync(join(target, "ttt.sqlite-wal")), false)
  assert.throws(() => backupStore({ databasePath: store, target, now: NOW }), /EEXIST/)
})

test("incomplete or mismatched backups refuse", async() => {
  const home = await mkdtemp(join(scratch, "home-"))
  const store = join(home, "ttt.sqlite")
  openWriter(store).close()
  const fresh = (name: string): string => { const target = join(scratch, name); backupStore({ databasePath: store, target, now: NOW }); return target }
  const missing = fresh("missing")
  await rm(join(missing, "manifest.json"))
  assert.throws(() => verifyBackup(missing), /incomplete/)
  const corrupt = fresh("corrupt")
  const bytes = await readFile(join(corrupt, "ttt.sqlite"))
  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1
  await writeFile(join(corrupt, "ttt.sqlite"), bytes)
  assert.throws(() => verifyBackup(corrupt), /size or SHA-256/)
  for (const [name, edit] of [["incarnation", { incarnation: "00000000-0000-4000-8000-0000000000ff" }], ["format", { format: 2 }], ["extra", { note: "x" }]] as const) {
    const target = fresh(`edited-${name}`)
    const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8")) as Record<string, unknown>
    const edited = Object.fromEntries(Object.entries({ ...manifest, ...edit }).sort(([a], [b]) => a.localeCompare(b)))
    await writeFile(join(target, "manifest.json"), JSON.stringify(edited))
    assert.throws(() => verifyBackup(target), /incarnation differs|unsupported backup format|unexpected fields/, name)
  }
})

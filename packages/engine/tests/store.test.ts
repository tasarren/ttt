import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { afterAll, test, vi } from "vitest"

import { EngineStore, SCHEMA_DIGEST, SCHEMA_VERSION, StoreError, StoreErrorCode } from "../src/index.ts"
import type { BoardDatabase } from "../src/index.ts"

const STAMP = "2026-10-23T12:00:00.000Z"
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE = "00000000-0000-4000-8000-000000000002"
const roots: string[] = []
afterAll(async() => { for (const root of roots) await rm(root, { recursive: true, force: true }) })
async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ttt-store-"))
  roots.push(root)
  return root
}
function raw(path: string, statement: string): void {
  const client = new DatabaseSync(path)
  try { client.exec(statement) } finally { client.close() }
}
async function files(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of (await readdir(dir)).sort()) out[name] = createHash("sha256").update(await readFile(join(dir, name))).digest("hex")
  return out
}
const coded = (code: StoreErrorCode) => (error: unknown) => error instanceof StoreError && error.code === code
const writeCount = (db: BoardDatabase) => db.read((tx) => tx.get<{ n: number }>(sql`select write_count as n from store_meta`)?.n)

test("ACC-11 store init, reopen, query-only readers, committed write_count and unchanged refusals", async() => {
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) })
  assert.equal(migrations.at(-1)?.hash, SCHEMA_DIGEST)
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  assert.throws(() => new EngineStore(path).openReader(), coded(StoreErrorCode.Unknown))
  assert.deepEqual(await readdir(dir), [], "a missing store is never created by a reader")
  const db = new EngineStore(path).openWriter()
  const pragma = (name: string) => db.read((tx) => Object.values(tx.get(sql.raw(`pragma ${name}`)) ?? {})[0])
  assert.deepEqual(["journal_mode", "synchronous", "foreign_keys", "busy_timeout", "query_only"].map(pragma), ["wal", 2, 1, 5000, 1])
  assert.deepEqual(db.read((tx) => tx.get(sql`select id, schema_version, min_reader_version, schema_digest, write_count from store_meta`)),
    { id: 1, schema_version: SCHEMA_VERSION, min_reader_version: SCHEMA_VERSION, schema_digest: SCHEMA_DIGEST, write_count: 0 })
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION}, 'Demo', 'demo', ${STAMP})`)
    return { value: undefined, changed: true }
  })
  assert.throws(() => db.write((tx) => { tx.run(sql`delete from sessions`); throw new Error("rejected") }), /rejected/)
  db.write(() => ({ value: undefined, changed: false }))
  assert.throws(() => { db.write((tx) => { tx.run(sql`insert into sessions values (${ALICE}, 'bad name', 'bad name', ${STAMP})`); return { value: undefined, changed: true } }) })
  assert.equal(writeCount(db), 1)
  const { incarnation } = db
  db.close()
  const reader = new EngineStore(path).openReader()
  try {
    assert.equal(reader.incarnation, incarnation)
    assert.equal(reader.read((tx) => tx.all(sql`select * from sessions`)).length, 1)
    assert.throws(() => { reader.write(() => ({ value: undefined, changed: false })) }, /reader connection cannot write/)
    assert.throws(() => reader.read((tx) => tx.run(sql`delete from sessions`)))
  } finally { reader.close() }
  for (const [statement, code] of [[`update store_meta set schema_version = ${SCHEMA_VERSION + 1}`, StoreErrorCode.Newer],
    [`update store_meta set schema_version = ${SCHEMA_VERSION}, schema_digest = '${"0".repeat(64)}'`, StoreErrorCode.Unknown]] as const) {
    raw(path, statement)
    const before = await files(dir)
    assert.throws(() => new EngineStore(path).openWriter(), coded(code))
    assert.throws(() => new EngineStore(path).openReader(), coded(code))
    assert.deepEqual(await files(dir), before)
  }
  const junk = join(await home(), "ttt.sqlite")
  await writeFile(junk, "not a database ".repeat(8))
  assert.throws(() => new EngineStore(junk).openWriter(), coded(StoreErrorCode.Unknown))
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const prepare = DatabaseSync.prototype.prepare
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("insert into \"store_meta\"")) throw new Error("injected")
    return prepare.call(this, statement)
  })
  const partial = join(await home(), "ttt.sqlite")
  assert.throws(() => new EngineStore(partial).openWriter())
  spy.mockRestore()
  raw(partial, "select 1")
  const check = new DatabaseSync(partial, { readOnly: true })
  assert.deepEqual(check.prepare("select name from sqlite_master").all(), [], "failed init rolls back its schema")
  check.close()
})

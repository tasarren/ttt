import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { afterAll, test, vi } from "vitest"

import { ForceRefusedError, ImportStoreError, SCHEMA_DIGEST, SCHEMA_VERSION, StoreError, StoreErrorCode, canonicalJson, createImportedStore, inspectStore, openReader, openWriter, rebuildImportedStore, replaceIncarnation, settleStore, snapshotStore } from "../src/index.ts"
import type { BoardDatabase, ImportSeed } from "../src/index.ts"

const STAMP = "2026-10-23T12:00:00.000Z"
const LATER = "2026-10-24T00:00:00.000Z"
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE = "00000000-0000-4000-8000-000000000002"
const BOB = "00000000-0000-4000-8000-000000000003"
const ROOT = "ttt-20261023-120000-0000000a"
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

function importSeed(importedAt: string): ImportSeed {
  const files = [{ path: "demo/messages/20261001/m.json", sha256: "0".repeat(64), kind: "message", outcome: "imported", reason: "message row" }]
  const manifest = canonicalJson({ files, sessions: [{ name: "demo", mailboxes: ["bob"] }] })
  const sourceDigest = createHash("sha256").update(manifest).digest("hex")
  const mapping = { sessions: [{ source: "demo", target: "Demo", reason: "capitalized (DEC-120)", id: SESSION }],
    teammates: [{ source: "alice", target: "Alice", reason: "capitalized (DEC-120)", session: "demo", sessionId: SESSION, id: ALICE },
      { source: "bob", target: "Bob", reason: "capitalized (DEC-120)", session: "demo", sessionId: SESSION, id: BOB }] }
  const report = { importedAt, sourceDigest, mapping, files, missingReceipts: [], counts: { sessions: 1, teammates: 2, threads: 1, messages: 1, recipients: 1, receipts: 1 } }
  return {
    sessions: [{ id: SESSION, name: "Demo", nameKey: "demo", createdAt: importedAt }],
    teammates: [{ id: ALICE, sessionId: SESSION, name: "Alice", nameKey: "alice", origin: "imported", createdAt: importedAt },
      { id: BOB, sessionId: SESSION, name: "Bob", nameKey: "bob", origin: "imported", createdAt: importedAt }],
    threads: [{ id: ROOT, creatorSessionId: null, subject: null, createdAt: STAMP }],
    messages: [{ id: ROOT, threadId: ROOT, senderId: ALICE, createdAt: STAMP, kind: "message", priority: "normal", replyExpected: false, body: "hi", sourceMeta: canonicalJson({ messageId: ROOT }) }],
    recipients: [{ messageId: ROOT, position: 0, teammateId: BOB }],
    receipts: [{ messageId: ROOT, recipientId: BOB, state: "unread", mailboxSeq: null, enqueuedAt: STAMP, sourceRecord: "{}" }],
    sequences: [{ teammateId: BOB, nextSeq: 1 }],
    ledger: { importedAt, sourceDigest, sourceManifest: manifest, identityMapping: canonicalJson(mapping), report: canonicalJson(report) },
  }
}

test("ACC-11 store init, reopen, query-only readers, committed write_count and unchanged refusals", async() => {
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) })
  assert.equal(migrations.at(-1)?.hash, SCHEMA_DIGEST)
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  assert.throws(() => openReader(path), coded(StoreErrorCode.Unknown))
  assert.deepEqual(await readdir(dir), [], "a missing store is never created by a reader")
  const db = openWriter(path)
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
  const reader = openReader(path)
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
    assert.throws(() => openWriter(path), coded(code))
    assert.throws(() => openReader(path), coded(code))
    assert.deepEqual(await files(dir), before)
  }
  const junk = join(await home(), "ttt.sqlite")
  await writeFile(junk, "not a database ".repeat(8))
  assert.throws(() => openWriter(junk), coded(StoreErrorCode.Unknown))
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const prepare = DatabaseSync.prototype.prepare
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("insert into \"store_meta\"")) throw new Error("injected")
    return prepare.call(this, statement)
  })
  const partial = join(await home(), "ttt.sqlite")
  assert.throws(() => openWriter(partial))
  spy.mockRestore()
  raw(partial, "select 1")
  const check = new DatabaseSync(partial, { readOnly: true })
  assert.deepEqual(check.prepare("select name from sqlite_master").all(), [], "failed init rolls back its schema")
  check.close()
})

test("TASK-27/28 producers: inspect, import rebuild guard, snapshot, settle and replaceIncarnation", async() => {
  const dir = await home()
  const plain = join(dir, "plain.sqlite")
  openWriter(plain).close()
  const plainBefore = await files(dir)
  assert.deepEqual({ ...inspectStore(plain), incarnation: "" }, { incarnation: "", schemaVersion: SCHEMA_VERSION, writeCount: 0, importedAt: null, sourceDigest: null })
  assert.throws(() => { rebuildImportedStore(plain, importSeed(STAMP)) }, (e: unknown) => e instanceof ForceRefusedError && /not created by an import/.test(e.message))
  assert.deepEqual(await files(dir), plainBefore)
  const path = join(dir, "ttt.sqlite")
  createImportedStore(path, importSeed(STAMP))
  const first = inspectStore(path)
  rebuildImportedStore(path, importSeed(LATER))
  const rebuilt = inspectStore(path)
  assert.notEqual(rebuilt.incarnation, first.incarnation)
  assert.deepEqual([rebuilt.writeCount, rebuilt.importedAt], [0, LATER])
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const prepare = DatabaseSync.prototype.prepare
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, source: string) {
    if (source.startsWith("insert into \"import_ledger\"")) throw new Error("injected ledger failure")
    return prepare.call(this, source)
  })
  assert.throws(() => { rebuildImportedStore(path, importSeed(STAMP)) }, (e: unknown) => e instanceof ImportStoreError && !e.committed)
  spy.mockRestore()
  assert.deepEqual(inspectStore(path), rebuilt, "failed rebuild rolls back")
  const writer = openWriter(path)
  try { writer.write((tx) => { tx.run(sql`update receipts set state = 'read', read_at = ${LATER}`); return { value: undefined, changed: true } }) } finally { writer.close() }
  const written = await files(dir)
  assert.throws(() => { rebuildImportedStore(path, importSeed(LATER)) }, (e: unknown) => e instanceof ForceRefusedError && /1 write after the import/.test(e.message))
  assert.deepEqual(await files(dir), written)
  const copy = join(dir, "copy.sqlite")
  const snap = snapshotStore(path, copy)
  assert.deepEqual(snap, { ...rebuilt, writeCount: 1 })
  assert.throws(() => snapshotStore(path, copy), /already exists/)
  settleStore(copy)
  const fresh = randomUUID()
  replaceIncarnation(copy, fresh)
  assert.deepEqual(inspectStore(copy), { ...snap, incarnation: fresh })
  assert.throws(() => { replaceIncarnation(copy, "not-a-uuid") }, /canonical UUID/)
  raw(copy, "update import_ledger set report = '[]'")
  assert.throws(() => inspectStore(copy), /ledger is malformed/)
  assert.throws(() => { rebuildImportedStore(copy, importSeed(STAMP)) }, ForceRefusedError)
})

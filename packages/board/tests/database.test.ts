import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"

import { BoardDatabase, SCHEMA_DIGEST, StoreError, StoreErrorCode, openReader, openWriter } from "../src/index.ts"
import type { BoardTransaction, WriteResult } from "../src/index.ts"

const LIMIT = { timeout: 60_000 }
const STAMP = "2026-10-23T12:00:00.000Z"
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE = "00000000-0000-4000-8000-000000000002"
const BOB = "00000000-0000-4000-8000-000000000003"
const ROOT = "ttt-20261023-120000-0000000a"
const EMPTY_SHA = createHash("sha256").update("").digest("hex")

const roots: string[] = []
after(async() => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ttt-database-"))
  roots.push(root)
  return root
}

function raw(path: string, statement: string): void {
  const client = new DatabaseSync(path)
  try {
    client.exec(statement)
  } finally {
    client.close()
  }
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const name of (await readdir(dir)).sort()) {
    files[name] = createHash("sha256").update(await readFile(join(dir, name))).digest("hex")
  }
  return files
}

async function assertRefused(dir: string, path: string, code: StoreErrorCode): Promise<void> {
  const before = await snapshot(dir)
  assert.throws(() => openWriter(path), (error: unknown) => error instanceof StoreError && error.code === code)
  assert.throws(() => openReader(path), (error: unknown) => error instanceof StoreError && error.code === code)
  assert.deepEqual(await snapshot(dir), before)
}

function pragma(db: BoardDatabase, name: string): unknown {
  return db.read((tx) => Object.values(tx.get(sql.raw(`pragma ${name}`)) ?? {})[0])
}

function writeCount(db: BoardDatabase): number {
  return db.read((tx) => tx.get<{ n: number }>(sql`select write_count as n from store_meta`)?.n ?? -1)
}

function seed(db: BoardDatabase): void {
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${SESSION}, 'Demo', 'demo', ${STAMP})`)
    tx.run(sql`insert into teammates values (${ALICE}, ${SESSION}, 'Alice', 'alice', 'tmux', ${STAMP})`)
    tx.run(sql`insert into teammates values (${BOB}, ${SESSION}, 'Bob', 'bob', 'tmux', ${STAMP})`)
    tx.run(sql`insert into threads values (${ROOT}, ${SESSION}, null, ${STAMP})`)
    tx.run(sql`insert into messages (id, thread_id, sender_id, created_at, kind, priority, reply_expected, body, body_bytes, body_sha256)
      values (${ROOT}, ${ROOT}, ${ALICE}, ${STAMP}, 'message', 'normal', 1, '', 0, ${EMPTY_SHA})`)
    tx.run(sql`insert into message_recipients values (${ROOT}, 0, ${BOB})`)
    tx.run(sql`insert into receipts (message_id, recipient_id, state, mailbox_seq, enqueued_at) values (${ROOT}, ${BOB}, 'unread', 1, ${STAMP})`)
    return { value: undefined, changed: true }
  })
}

test("fresh store initializes once with WAL, FULL, foreign keys and one metadata row", LIMIT, async() => {
  const path = join(await home(), "ttt.sqlite")
  const db = openWriter(path)
  try {
    assert.match(db.incarnation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(pragma(db, "journal_mode"), "wal")
    assert.equal(pragma(db, "synchronous"), 2)
    assert.equal(pragma(db, "foreign_keys"), 1)
    assert.equal(pragma(db, "busy_timeout"), 5000)
    const meta = db.read((tx) => tx.all(sql`select * from store_meta`))
    assert.deepEqual(meta, [{
      id: 1, schema_version: 1, min_reader_version: 1, schema_digest: SCHEMA_DIGEST,
      incarnation: db.incarnation, created_at: (meta[0] as { created_at: string }).created_at, write_count: 0,
    }])
    const tables = db.read((tx) => tx.all<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`))
    assert.deepEqual(tables.map((row) => row.name), [
      "mailbox_sequences", "message_recipients", "messages", "operation_result_bodies", "operation_results",
      "receipts", "sessions", "store_meta", "teammates", "threads",
    ])
  } finally {
    db.close()
  }
})

test("packaged migration digest matches the executable constant", LIMIT, () => {
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) })
  assert.equal(migrations.length, 1)
  assert.equal(migrations[0]?.hash, SCHEMA_DIGEST)
})

test("same-version reopen preserves incarnation and rows; readers are query-only", LIMIT, async() => {
  const path = join(await home(), "ttt.sqlite")
  const first = openWriter(path)
  seed(first)
  const incarnation = first.incarnation
  first.close()
  const again = openWriter(path)
  const reader = openReader(path)
  try {
    assert.equal(again.incarnation, incarnation)
    assert.equal(reader.incarnation, incarnation)
    assert.equal(writeCount(again), 1)
    assert.equal(reader.read((tx) => tx.all(sql`select id from messages`)).length, 1)
    assert.equal(pragma(reader, "query_only"), 1)
    assert.throws(() => { reader.write(() => ({ value: undefined, changed: false })) }, /reader connection cannot write/)
    assert.throws(() => reader.read((tx) => tx.run(sql`delete from receipts`)))
    assert.throws(() => again.read((tx) => tx.run(sql`delete from receipts`)))
    assert.equal(pragma(again, "query_only"), 1)
    again.write((tx) => {
      assert.equal(tx.get<{ query_only: number }>(sql`pragma query_only`)?.query_only, 0)
      return { value: undefined, changed: false }
    })
    // A caught failure of a nested read keeps the outer read query-only.
    assert.throws(() => {
      again.read((tx) => {
        assert.throws(() => again.read(() => 1))
        tx.run(sql`delete from receipts`)
      })
    })
    assert.equal(again.read((tx) => tx.all(sql`select * from receipts`)).length, 1)
    assert.equal(writeCount(again), 1)
  } finally {
    reader.close()
    again.close()
  }
})

test("write_count counts committed changes only", LIMIT, async() => {
  const db = openWriter(join(await home(), "ttt.sqlite"))
  try {
    seed(db)
    assert.equal(writeCount(db), 1)
    assert.equal(db.write((tx) => ({ value: tx.all(sql`select * from messages`).length, changed: false })), 1)
    assert.equal(writeCount(db), 1)
    assert.throws(() => db.write((tx) => {
      tx.run(sql`update receipts set state = 'read', read_at = ${STAMP}`)
      throw new Error("rejected")
    }), /rejected/)
    assert.equal(writeCount(db), 1)
    // An operation that catches its own nested rollback and commits nothing reports changed: false.
    db.write((tx) => {
      assert.throws(() => tx.transaction((inner) => {
        inner.run(sql`update receipts set state = 'read', read_at = ${STAMP}`)
        throw new Error("inner rollback")
      }), /inner rollback/)
      return { value: undefined, changed: false }
    })
    assert.equal(writeCount(db), 1)
    assert.equal(db.read((tx) => tx.get<{ state: string }>(sql`select state from receipts`))?.state, "unread")
    db.write((tx) => {
      tx.run(sql`update receipts set state = 'read', read_at = ${STAMP}`)
      return { value: undefined, changed: true }
    })
    assert.equal(writeCount(db), 2)
  } finally {
    db.close()
  }
})

test("write_count refuses to pass the safe integer limit and rolls back the change", LIMIT, async() => {
  const path = join(await home(), "ttt.sqlite")
  const first = openWriter(path)
  seed(first)
  first.close()
  raw(path, `update store_meta set write_count = ${String(Number.MAX_SAFE_INTEGER)}`)
  const db = openWriter(path)
  try {
    assert.throws(() => {
      db.write((tx) => {
        tx.run(sql`update receipts set state = 'read', read_at = ${STAMP}`)
        return { value: undefined, changed: true }
      })
    }, /safe integer limit/)
    assert.equal(writeCount(db), Number.MAX_SAFE_INTEGER)
    assert.equal(db.read((tx) => tx.get<{ state: string }>(sql`select state from receipts`))?.state, "unread")
  } finally {
    db.close()
  }
})

test("a thenable callback rolls back and closes the connection", LIMIT, async() => {
  const path = join(await home(), "ttt.sqlite")
  const db = openWriter(path)
  seed(db)
  const pending = (): unknown => Promise.resolve()
  const kept: BoardTransaction[] = []
  assert.throws(() => {
    db.write((tx) => {
      kept.push(tx)
      tx.run(sql`delete from receipts`)
      return pending() as WriteResult<undefined>
    })
  }, /must be synchronous/)
  const late = kept[0]
  assert.ok(late !== undefined)
  // A continuation after the await finds the connection closed, not an open transaction.
  assert.throws(() => late.run(sql`delete from receipts`))
  assert.throws(() => { db.read(() => 1) })
  db.close()
  const again = openReader(path)
  try {
    // A caught failure of a nested read keeps the outer read query-only.
    assert.throws(() => {
      again.read((tx) => {
        assert.throws(() => again.read(() => 1))
        tx.run(sql`delete from receipts`)
      })
    })
    assert.equal(again.read((tx) => tx.all(sql`select * from receipts`)).length, 1)
    assert.equal(writeCount(again), 1)
  } finally {
    again.close()
  }
})

test("missing reader store and empty store refuse without creating schema", LIMIT, async() => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  assert.throws(() => openReader(path), (error: unknown) => error instanceof StoreError && error.code === StoreErrorCode.Unknown)
  assert.deepEqual(await readdir(dir), [])
})

test("version 1 store with another schema digest refuses STORE_UNKNOWN unchanged", LIMIT, async() => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  openWriter(path).close()
  raw(path, `update store_meta set schema_digest = '${"0".repeat(64)}'`)
  await assertRefused(dir, path, StoreErrorCode.Unknown)
})

test("newer schema or reader version refuses STORE_NEWER unchanged", LIMIT, async() => {
  for (const column of ["schema_version", "min_reader_version"]) {
    const dir = await home()
    const path = join(dir, "ttt.sqlite")
    openWriter(path).close()
    raw(path, `update store_meta set ${column} = 2`)
    await assertRefused(dir, path, StoreErrorCode.Newer)
  }
})

test("forged or malformed store_meta refuses STORE_UNKNOWN unchanged", LIMIT, async() => {
  const columns = "id, schema_version, min_reader_version, schema_digest, incarnation, created_at, write_count"
  const good = `1, 1, 1, '${SCHEMA_DIGEST}', '${SESSION}', '${STAMP}', 0`
  const rows: Record<string, string> = {
    "second id": good.replace(/^1/, "2"),
    "fractional reader": good.replace("1, 1, 1", "1, 1, 0.5"),
    "negative reader": good.replace("1, 1, 1", "1, 1, -1"),
    "text version": good.replace("1, 1, 1", "1, '1', 1"),
    "invalid incarnation": good.replace(SESSION, "not-a-uuid"),
    "non-canonical stamp": good.replace(STAMP, "2026-10-23T12:00:00Z"),
    "negative write count": good.replace(/0$/, "-1"),
  }
  for (const [label, values] of Object.entries(rows)) {
    const dir = await home()
    const path = join(dir, "ttt.sqlite")
    raw(path, `create table store_meta (${columns}); insert into store_meta values (${values})`)
    const before = await snapshot(dir)
    assert.throws(() => openWriter(path), (error: unknown) => error instanceof StoreError && error.code === StoreErrorCode.Unknown, label)
    assert.deepEqual(await snapshot(dir), before, label)
  }
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  raw(path, "create table store_meta (id, schema_version); insert into store_meta values (1, 1)")
  await assertRefused(dir, path, StoreErrorCode.Unknown)

  const viewDir = await home()
  const view = join(viewDir, "ttt.sqlite")
  raw(view, "create table other (id); create view store_meta as select * from other")
  raw(view, "drop table other")
  await assertRefused(viewDir, view, StoreErrorCode.Unknown)

  const hugeDir = await home()
  const huge = join(hugeDir, "ttt.sqlite")
  raw(huge, `create table store_meta (${columns}); insert into store_meta values (${good.replace(/0$/, "9223372036854775807")})`)
  await assertRefused(hugeDir, huge, StoreErrorCode.Unknown)
})

test("a newer store with extra metadata columns still refuses STORE_NEWER", LIMIT, async() => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  openWriter(path).close()
  raw(path, "alter table store_meta add column future_field text; update store_meta set schema_version = 2")
  await assertRefused(dir, path, StoreErrorCode.Newer)
})

test("tables without store_meta and non-SQLite files refuse STORE_UNKNOWN unchanged", LIMIT, async() => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  raw(path, "create table unrelated (id integer primary key); insert into unrelated values (1)")
  await assertRefused(dir, path, StoreErrorCode.Unknown)
  const check = new DatabaseSync(path, { readOnly: true })
  assert.equal(check.prepare("pragma journal_mode").get()?.["journal_mode"], "delete")
  check.close()
  // A leftover rollback journal disables the immutable probe; the refusal still changes nothing.
  // No later oracle opens this file: SQLite would treat the journal as hot and try to recover it.
  await writeFile(`${path}-journal`, "leftover journal bytes")
  await assertRefused(dir, path, StoreErrorCode.Unknown)

  const junkDir = await home()
  const junk = join(junkDir, "ttt.sqlite")
  await writeFile(junk, "not a database, just text padding the header".repeat(4))
  await assertRefused(junkDir, junk, StoreErrorCode.Unknown)
})

test("openWriter rolls back the generated schema when metadata insertion fails", LIMIT, async(t) => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  // Test-owned interception of the real initializer: fail after every schema statement ran.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const original = DatabaseSync.prototype.prepare
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("insert into \"store_meta\"")) throw new Error("injected metadata failure")
    return original.call(this, statement)
  })
  assert.throws(() => openWriter(path), (error: unknown) => error instanceof Error && String(error.cause) === "Error: injected metadata failure")
  assert.ok(prepare.mock.calls.some((call) => call.arguments[0].startsWith("CREATE TABLE")))
  prepare.mock.restore()
  const check = new DatabaseSync(path, { readOnly: true })
  assert.deepEqual(check.prepare("select name from sqlite_master").all(), [])
  check.close()
  openWriter(path).close()
})

test("openWriter rolls back when the second schema statement fails", LIMIT, async(t) => {
  const dir = await home()
  const path = join(dir, "ttt.sqlite")
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `call` below
  const original = DatabaseSync.prototype.prepare
  let creates = 0
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("CREATE") && ++creates === 2) throw new Error("injected schema failure")
    return original.call(this, statement)
  })
  assert.throws(() => openWriter(path), (error: unknown) => error instanceof Error && String(error.cause) === "Error: injected schema failure")
  prepare.mock.restore()
  assert.equal(creates, 2)
  const check = new DatabaseSync(path, { readOnly: true })
  assert.deepEqual(check.prepare("select name from sqlite_master").all(), [])
  check.close()
  openWriter(path).close()
})

test("constraints reject invalid rows independently and roll back the whole write", LIMIT, async() => {
  const db = openWriter(join(await home(), "ttt.sqlite"))
  try {
    seed(db)
    const reply = "ttt-20261023-120001-0000000b"
    const message = (id: string, overrides: string): string =>
      `insert into messages (id, thread_id, sender_id, created_at, kind, priority, reply_expected, body, body_bytes, body_sha256)
       values ${overrides.replaceAll("$ID", id)}`
    const valid = `('$ID', '${ROOT}', '${ALICE}', '${STAMP}', 'reply', 'normal', 0, '', 0, '${EMPTY_SHA}')`
    const cases: Record<string, string> = {
      "sessions name alphabet": `insert into sessions values ('${BOB}', 'bad name', 'bad name', '${STAMP}')`,
      "sessions name key": `insert into sessions values ('${BOB}', 'Other', 'Other', '${STAMP}')`,
      "sessions case-insensitive unique": `insert into sessions values ('${BOB}', 'DEMO', 'demo', '${STAMP}')`,
      "teammate session FK": `insert into teammates values ('${BOB}x', '${BOB}', 'Carol', 'carol', 'tmux', '${STAMP}')`,
      "teammate unique key in session": `insert into teammates values ('${BOB}x', '${SESSION}', 'ALICE', 'alice', 'tmux', '${STAMP}')`,
      "teammate origin": `insert into teammates values ('${BOB}x', '${SESSION}', 'Carol', 'carol', 'guess', '${STAMP}')`,
      "thread creator FK": `insert into threads values ('${reply}', '${BOB}', null, '${STAMP}')`,
      "message stamp": message(reply, valid.replace(STAMP, "2026-10-23 12:00:00")),
      "message kind": message(reply, valid.replace("'reply'", "'note'")),
      "message thread FK": message(reply, valid.replace(`'${ROOT}', '${ALICE}'`, `'${reply}', '${ALICE}'`)),
      "message sender FK": message(reply, valid.replace(ALICE, BOB.replace("3", "9"))),
      "message duplicate id": message(ROOT, valid),
      "message body digest": message(reply, valid.replace(EMPTY_SHA, EMPTY_SHA.toUpperCase())),
      "recipient duplicate teammate": `insert into message_recipients values ('${ROOT}', 1, '${BOB}')`,
      "receipt without audience row": `insert into receipts (message_id, recipient_id, state, mailbox_seq, enqueued_at) values ('${ROOT}', '${ALICE}', 'unread', 1, '${STAMP}')`,
      "receipt new row needs sequence": "update receipts set mailbox_seq = null",
      "receipt read needs read_at": "update receipts set state = 'read'",
      "receipt audit pair": "update receipts set read_by_session = 'demo'",
      "receipt state": "update receipts set state = 'gone'",
      "store_meta singleton": "insert into store_meta select 2, schema_version, min_reader_version, schema_digest, incarnation, created_at, 0 from store_meta",
      "result op": `insert into operation_results values ('${BOB}', '${SESSION}', 'prune', '${ALICE}', 1, 1, '{}', '{}', null, '${STAMP}')`,
      "result previous FK": `insert into operation_results values ('${BOB}', '${SESSION}', 'ack-all', '${ALICE}', 1, 1, '{}', '{}', '${SESSION}', '${STAMP}')`,
      "mailbox next_seq positive": `insert into mailbox_sequences values ('${BOB}', 0)`,
      "session null key": `insert into sessions values (null, 'Other', 'other', '${STAMP}')`,
      "teammate null key": `insert into teammates values (null, '${SESSION}', 'Carol', 'carol', 'tmux', '${STAMP}')`,
      "thread null key": `insert into threads values (null, null, null, '${STAMP}')`,
      "mailbox null key": "insert into mailbox_sequences values (null, 1)",
      "result null key": `insert into operation_results values (null, '${SESSION}', 'send', '${ALICE}', 1, 1, '{}', '{}', null, '${STAMP}')`,
    }
    const before = db.read((tx) => tx.all(sql`select * from receipts`))
    for (const [label, statement] of Object.entries(cases)) {
      assert.throws(() => {
        db.write((tx) => {
          tx.run(sql`insert into mailbox_sequences values (${ALICE}, 5)`)
          tx.run(sql.raw(statement))
          return { value: undefined, changed: true }
        })
      }, Error, label)
    }
    assert.deepEqual(db.read((tx) => tx.all(sql`select * from mailbox_sequences`)), [])
    assert.deepEqual(db.read((tx) => tx.all(sql`select * from receipts`)), before)
    assert.equal(writeCount(db), 1)
  } finally {
    db.close()
  }
})

test("imported receipts keep absent facts and historical references without message FKs", LIMIT, async() => {
  const db = openWriter(join(await home(), "ttt.sqlite"))
  try {
    seed(db)
    const pruned = "ttt-20261001-000000-deadbeef"
    db.write((tx) => {
      tx.run(sql`insert into threads values (${pruned}, null, null, ${STAMP})`)
      tx.run(sql`insert into messages (id, thread_id, sender_id, created_at, kind, priority, reply_expected, in_reply_to, body, body_bytes, body_sha256, source_meta)
        values ('ttt-20261001-000001-0000000c', ${pruned}, ${ALICE}, ${STAMP}, 'reply', 'normal', 0, ${pruned}, '', 0, ${EMPTY_SHA}, '{}')`)
      tx.run(sql`insert into message_recipients values ('ttt-20261001-000001-0000000c', 0, ${BOB})`)
      tx.run(sql`insert into receipts (message_id, recipient_id, state, mailbox_seq, enqueued_at, superseded_by, source_record)
        values ('ttt-20261001-000001-0000000c', ${BOB}, 'superseded', null, ${STAMP}, ${pruned}, '{}')`)
      return { value: undefined, changed: true }
    })
    assert.equal(db.read((tx) => tx.get<{ n: number }>(sql`select count(*) as n from receipts where mailbox_seq is null and superseded_at is null`))?.n, 1)
  } finally {
    db.close()
  }
})

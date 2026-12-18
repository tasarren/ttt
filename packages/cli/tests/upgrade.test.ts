import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vitest"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"
import { sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { SCHEMA_DIGEST, SCHEMA_VERSION, openReader, openWriter } from "@ttt/board"
import { backupStore } from "@ttt/migrations"

import { RecoveryStore } from "../src/client/recovery.ts"
import { loadDaemonConfig } from "../src/settings.ts"

const exec = promisify(execFile)
const root = fileURLToPath(new URL("../../../", import.meta.url))
const BIN = fileURLToPath(new URL("../src/ttt.ts", import.meta.url))
// Every older schema: 1 up to the one before SCHEMA_VERSION, so a new migration joins the list by itself.
const OLDER = Array.from({ length: SCHEMA_VERSION - 1 }, (_, n) => n + 1)
const MIGRATIONS = fileURLToPath(new URL("../../board/migrations/", import.meta.url))

type Run = { stdout: string }
const run = async(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Run> => {
  try {
    return { stdout: (await exec(process.execPath, [bin, ...args], { cwd, env, maxBuffer: 8 * 1024 * 1024 })).stdout }
  } catch(error) {
    const stderr = (error as { stderr?: string }).stderr
    throw new Error(`${args.join(" ")}: ${stderr ?? String(error)}`, { cause: error })
  }
}

/**
 * ACC-40/48/61 body: an older schema store and its backup upgrade on daemon start. A v0.2.3 (schema 4) joined
 * Claude chat keeps route null until it joins again.
 * Runs against the source bin here and the packed bin in the release test.
 */
async function upgradesStore(bin: string, version: number): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "ttt-acc40-"))
  const path = join(home, "ttt.sqlite")
  const [initial, ...later] = readMigrationFiles({ migrationsFolder: MIGRATIONS })
  assert.ok(initial !== undefined)
  const at = "2026-11-01T12:00:00.000Z"
  const id = (n: string): string => `00000000-0000-4000-8000-00000000000${n}`
  const [session, alice, bob] = [id("1"), id("2"), id("3")] as const
  const [root, reply, orphan] = ["ttt-20261101-120000-0000000a", "ttt-20261101-120000-0000000b", "ttt-20261101-120000-0000000c"] as const
  const pruned = "ttt-20261101-115900-0000000d"
  const binding = randomUUID()
  const message = (id: string, thread: string, sender: string, kind: string, body: string): string =>
    `insert into messages (id,thread_id,sender_id,created_at,kind,priority,reply_expected,in_reply_to,body,body_bytes,body_sha256)
      values ('${id}','${thread}','${sender}','${at}','${kind}','normal',0,${kind === "reply" ? `'${thread}'` : "null"},'${body}',${body.length},'${createHash("sha256").update(body).digest("hex")}');`
  const v1 = new DatabaseSync(path)
  v1.exec(initial.sql.join("\n"))
  v1.exec(`insert into store_meta values (1, 1, 1, '${initial.hash}', '${randomUUID()}', '${at}', 4);
    insert into sessions values ('${session}','Work','work','${at}');
    insert into teammates (id,session_id,name,name_key,origin,created_at) values ('${alice}','${session}','A','a','tmux','${at}'), ('${bob}','${session}','B','b','imported','${at}');
    insert into threads values ('${root}','${session}','hello','${at}'), ('${pruned}',null,null,'${at}');
    ${message(root, root, alice, "message", "hello")} ${message(reply, root, bob, "reply", "hi back")} ${message(orphan, pruned, alice, "reply", "late")}
    insert into message_recipients values ('${root}',0,'${bob}'), ('${reply}',0,'${alice}'), ('${orphan}',0,'${bob}');
    insert into receipts (message_id,recipient_id,state,mailbox_seq,enqueued_at,read_at) values ('${root}','${bob}','read',1,'${at}','${at}'),
      ('${reply}','${alice}','unread',1,'${at}',null), ('${orphan}','${bob}','unread',2,'${at}',null);
    insert into mailbox_sequences values ('${alice}',2), ('${bob}',3);
    insert into runtime_bindings values ('${binding}','${alice}','tmux','{"pane":"%1"}',1,'${at}');
    insert into deliveries values ('${reply}','${alice}','normal',0,null,1,'t1','${binding}');`)
  for (const [n, step] of later.slice(0, version - 1).entries()) {
    v1.exec(`${step.sql.join("\n")}; update store_meta set schema_version = ${n + 2}, min_reader_version = ${n + 2}, schema_digest = '${step.hash}'`)
  }
  if (version === 4) v1.exec(`insert into runtime_bindings values ('${randomUUID()}','${bob}','claude','c-old',1,'${at}')`)
  v1.close()
  const tables = ["sessions", "messages", "message_recipients", "receipts", "mailbox_sequences", "runtime_bindings", "deliveries", "operation_results"]
  // Columns a later migration adds; the rest must survive every upgrade byte for byte.
  const columns: Record<string, string> = { runtime_bindings: "id, teammate_id, kind, descriptor, active, created_at",
    receipts: "message_id, recipient_id, state, mailbox_seq, enqueued_at, notified_at, read_at, acked_at",
    messages: "store_seq, id, thread_id, sender_id, created_at, kind, body" }
  const fingerprint = (db: DatabaseSync): string => createHash("sha256").update(JSON.stringify([...tables.map((table) =>
    db.prepare(`select ${columns[table] ?? "*"} from ${table} order by 1, 2`).all()),
  db.prepare("select id, session_id, name, origin from teammates order by id").all(), db.prepare("select id, creator_session_id, subject, created_at from threads order by id").all()])).digest("hex")
  const read = <T>(query: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(path, { readOnly: true }); try { return JSON.parse(JSON.stringify(query(db))) as T } finally { db.close() } }
  // The runtime_bindings rebuild keeps the binding a delivery attempt references; checked on a copy, since
  // the daemon below resets and retries that attempt on start.
  const direct = join(home, "direct.sqlite")
  await copyFile(path, direct)
  const old = (file: string): string => { const db = new DatabaseSync(file, { readOnly: true }); try { return fingerprint(db) } finally { db.close() } }
  const kept = old(direct)
  openWriter(direct).close()
  assert.equal(old(direct), kept, "the rebuild keeps every binding and delivery row")
  await rm(direct)
  const v = new DatabaseSync(path)
  v.exec("delete from deliveries")
  v.close()
  const before = read(fingerprint)
  const backup = join(home, "old-backup")
  backupStore({ databasePath: path, target: backup, now: at })
  const meta = (): unknown => read((db) => db.prepare("select schema_version, schema_digest, write_count from store_meta").get())
  const upgraded = { schema_version: SCHEMA_VERSION, schema_digest: SCHEMA_DIGEST, write_count: 4 }
  const start = async(): Promise<void> => {
    const started = await run(bin, ["daemon", "start"], { ...process.env, TTT_HOME: home }, home)
    assert.match(started.stdout, /"kind":"ready"/)
    await run(bin, ["daemon", "stop"], { ...process.env, TTT_HOME: home }, home)
  }
  try {
    await start()
    assert.deepEqual(meta(), upgraded)
    assert.equal(read(fingerprint), before, "row counts and message bytes are unchanged")
    // Short IDs are backfilled: threads count per UTC day by creation, messages per thread.
    assert.deepEqual(read((db) => db.prepare("select id, state, root_sender_id, ref from threads order by id").all()),
      [{ id: pruned, state: "open", root_sender_id: null, ref: "T20261101-1" }, { id: root, state: "open", root_sender_id: alice, ref: "T20261101-2" }])
    assert.deepEqual(read((db) => db.prepare("select id, thread_seq from messages order by store_seq").all()),
      [{ id: root, thread_seq: 1 }, { id: reply, thread_seq: 2 }, { id: orphan, thread_seq: 1 }])
    await start()
    assert.deepEqual([meta(), read(fingerprint)], [upgraded, before], "the migration applies once")
    // An older backup stays restorable and upgrades on the next open.
    await run(bin, ["db", "restore", backup], { ...process.env, TTT_HOME: home }, home)
    assert.equal(read((db) => db.prepare("select schema_version from store_meta").get())?.["schema_version"], version)
    await start()
    assert.deepEqual([read(fingerprint), read((db) => db.prepare("select count(*) as n from threads where root_sender_id is not null").get())],
      [before, { n: 1 }])
    const routes = (): unknown => read((db) => db.prepare("select descriptor, route from runtime_bindings order by kind").all())
    if (version === 4) {
      assert.deepEqual(routes(), [{ descriptor: "c-old", route: null }, { descriptor: "{\"pane\":\"%1\"}", route: null }])
      const env = { ...process.env, TTT_HOME: home, CLAUDE_CODE_SESSION_ID: "c-old" }
      assert.match((await run(bin, ["join", "Work", "--name", "B"], env, home)).stdout, /already joined as Work:B/)
      await run(bin, ["daemon", "stop"], env, home)
      assert.deepEqual(routes(), [{ descriptor: "c-old", route: JSON.stringify({ trigger: join(home, "wake", "c-old") }) }, { descriptor: "{\"pane\":\"%1\"}", route: null }])
    }
  } finally { await rm(home, { recursive: true, force: true }) }
}

// One test per schema: each runs several daemon starts, so a shared 60 s budget times out on a loaded machine.
for (const version of OLDER) {
  test(`ACC-40/61 a schema ${version} store and its backup upgrade once on daemon start and keep every row`, async() => {
    await upgradesStore(BIN, version)
  })
}

test("the packed candidate ships its assets, upgrades older stores and survives backup, restore and recovery", { timeout: 300_000 }, async() => {
  await mkdir(join(root, "tmp"), { recursive: true })
  const work = await mkdtemp(join(root, "tmp/release-proof-upgrade-"))
  const home = await mkdtemp(join(tmpdir(), "ttt-upgrade-home-"))
  try {
    const pack = join(work, "pack")
    const candidate = join(work, "candidate")
    for (const path of [pack, candidate]) await mkdir(path)
    // TTT_TARBALL proves an existing `pnpm pack` output; otherwise the test packs the checkout itself.
    const given = process.env["TTT_TARBALL"]
    if (given === undefined) await exec("pnpm", ["pack", "--pack-destination", pack], { cwd: root })
    const tarball = given ?? (await readdir(pack)).filter((name) => name.endsWith(".tgz")).map((name) => join(pack, name))[0]
    assert.ok(tarball !== undefined)
    const entries = (await exec("tar", ["-tzf", tarball])).stdout.split("\n")
    for (const asset of ["package/dist/ttt.mjs", "package/dist/database.mjs", "package/dist/daemon-worker.mjs", "package/skills/ttt/SKILL.md",
      "package/opencode-plugin/index.mjs", "package/opencode-plugin/package.json"]) {
      assert.ok(entries.includes(asset), asset)
    }
    const shipped = (await readdir(MIGRATIONS, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => `package/migrations/${entry.name}/migration.sql`).sort()
    assert.equal(shipped.length, SCHEMA_VERSION, "one migration per schema version")
    assert.deepEqual(entries.filter((entry) => entry.endsWith("/migration.sql")).sort(), shipped)
    await exec("tar", ["-xzf", tarball, "-C", candidate])
    const newBin = join(candidate, "package", "dist", "ttt.mjs")
    assert.match((await run(newBin, ["--help"], { ...process.env, TTT_HOME: home }, work)).stdout, /ttt tmux/)
    for (const version of OLDER) await upgradesStore(newBin, version)

    // A store the packed build made: two chats exchange mail across sessions.
    const candidateEnv: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home, TMUX: "", TMUX_PANE: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "",
      OPENCODE_SESSION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "" }
    const as = async(who: string, ...args: string[]): Promise<string> => {
      const [session = "", name = ""] = who.split(":")
      const env = { ...candidateEnv, TTT_CHAT: `upgrade-${who}` }
      await run(newBin, ["join", session, "--name", name], env, work)
      return (await run(newBin, args, env, work)).stdout
    }
    for (const who of ["Work:A", "Work:B", "Other:MAIN"]) await as(who, "whoami")
    assert.match(await as("Work:A", "send", "Other:MAIN", "--no-reply", "--", "cross from new"), /queued/)
    assert.match(await as("Other:MAIN", "read"), /cross from new/)
    assert.match(await as("Work:B", "send", "A", "--no-reply", "--", "reply to A"), /queued/)
    assert.match(await as("Work:A", "read"), /reply to A/)

    await run(newBin, ["daemon", "stop"], candidateEnv, work)
    const db = openReader(join(home, "ttt.sqlite"))
    const ids = db.read((tx) => tx.all<{ session_id: string; id: string; name: string }>(sql`select t.session_id, t.id, t.name from teammates t`))
    const a = ids.find((row) => row.name.toLowerCase() === "a")
    const b = ids.find((row) => row.name.toLowerCase() === "b")
    assert.ok(a !== undefined && b !== undefined)
    const requestId = randomUUID()
    const saved = await (await RecoveryStore.open(home)).publish({ v: 1, inputVersion: 1, resultVersion: 1, requestId,
      incarnation: db.incarnation, configRevision: (await loadDaemonConfig(home)).configRevision,
      caller: { mode: "explicit" }, op: "send", input: { actor: { sessionId: a.session_id, teammateId: a.id },
        targets: [{ sessionId: b.session_id, teammateId: b.id }], body: "pending", subject: null, priority: "normal",
        replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } })
    db.close()

    await run(newBin, ["db", "backup", join(work, "snapshot")], candidateEnv, work)
    await run(newBin, ["db", "restore", join(work, "snapshot")], candidateEnv, work)
    await run(newBin, ["daemon", "start"], candidateEnv, work)
    const restarted = JSON.parse((await run(newBin, ["daemon", "status"], candidateEnv, work)).stdout) as {
      application: { kind: string; incarnation?: string }
    }
    assert.equal(restarted.application.kind, "ready", JSON.stringify(restarted))
    assert.notEqual(restarted.application.incarnation, saved.request.incarnation)

    await assert.rejects(run(newBin, ["recover", "retry", requestId], candidateEnv, work), (error: Error) => {
      assert.match(error.message, /STORE_INCARNATION_MISMATCH/)
      return true
    })
    assert.ok(await (await RecoveryStore.open(home)).select(requestId, saved.request.incarnation) !== null, "old envelope retained")
    await run(newBin, ["daemon", "stop"], candidateEnv, work)
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
})

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { promisify } from "node:util"
import { test } from "vitest"
import { openReader } from "@ttt/board"

import { dispose, tempHome, ttt, tttAs } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const KILL = new URL("./fixtures/kill.mjs", import.meta.url).pathname

const tree = async(root: string): Promise<Record<string, string>> => Object.fromEntries<string>(await Promise.all((await readdir(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map(async(entry) => [relative(root, join(entry.parentPath, entry.name)), createHash("sha256").update(await readFile(join(entry.parentPath, entry.name))).digest("hex")] as const)))
const rows = (home: string, query: string): unknown[] => { const db = openReader(join(home, "ttt.sqlite")); try { return db.read((tx) => tx.all(query)) } finally { db.close() } }

/** `ttt migrate` killed by SIGKILL at `at` (fixtures/kill.mjs). */
async function killed(home: string, at: string): Promise<string | null> {
  return exec(process.execPath, ["--import", KILL, BIN, "migrate"], { env: { ...process.env, TTT_HOME: home, TTT_KILL_AT: at } })
    .then(() => null, (error: unknown) => (error as { signal: string | null }).signal)
}

async function legacyHome(): Promise<string> {
  const home = await tempHome()
  const work = join(home, "boards", "work")
  // One acked and one unread v0.2.0 message from A to B.
  for (const [n, body, receipt] of [[1, "already read", { state: "acked", readAt: "2026-10-01T12:01:00.000Z", ackedAt: "2026-10-01T12:02:00.000Z", ackNote: "seen" }], [2, "still unread", {}]] as const) {
    const id = `ttt-20261001-120000-0000000${String(n)}`
    const timestamp = `2026-10-01T12:00:0${String(n)}.000Z`
    await mkdir(join(work, "messages", "20261001"), { recursive: true })
    await mkdir(join(work, "mailboxes", "B"), { recursive: true })
    await writeFile(join(work, "messages", "20261001", `${id}.json`), JSON.stringify({ boardVersion: 7, messageId: id, threadId: id, kind: "message", timestamp, from: "A", recipients: ["B"], replyExpected: true, priority: "normal", body }))
    await writeFile(join(work, "mailboxes", "B", `${id}.json`), JSON.stringify({ receiptVersion: 1, messageId: id, recipient: "B", enqueuedAt: timestamp, state: "unread", seq: n, ...receipt }))
  }
  await writeFile(join(home, "settings.json"), "{ \"readMax\": 5 }")
  return home
}

test("ACC-28/29/30 through ttt migrate: dry run, import, refusals, interruption, runtime use, backup and consented cleanup", async() => {
  const home = await legacyHome()
  try {
    const sources = await tree(home)
    const dry = await ttt(home, "migrate", "--dry-run")
    assert.deepEqual([dry.code, /1 session\(s\), 2 teammate\(s\) would import; no changes/.test(dry.stdout)], [0, true], dry.stderr)
    assert.deepEqual(await tree(home), sources, "dry run writes nothing")

    // SIGKILL inside the import transaction: nothing committed. The reserved file refuses a plain rerun; --force completes it.
    assert.equal(await killed(home, "import"), "SIGKILL")
    assert.throws(() => rows(home, "select 1"), /STORE_UNKNOWN/, "no schema or rows committed")
    assert.match((await ttt(home, "migrate")).stderr, /import destination already exists/)
    const forced = await ttt(home, "migrate", "--force")
    assert.equal(forced.code, 0, forced.stderr)
    assert.match(forced.stdout, /imported 1 session\(s\), 2 teammate\(s\), 2 message\(s\)/)
    // SIGKILL right after the commit keeps the committed store; a normal repeat refuses.
    await rm(join(home, "ttt.sqlite"))
    await rm(join(home, "config.jsonc"), { force: true })
    assert.equal(await killed(home, "commit"), "SIGKILL")
    assert.deepEqual(rows(home, "select count(*) as n from messages"), [{ n: 2 }])
    const repeat = await ttt(home, "migrate")
    assert.deepEqual([repeat.code, /already exists/.test(repeat.stderr)], [1, true])
    assert.deepEqual(Object.fromEntries(Object.entries(await tree(home)).filter(([path]) => path in sources)), sources, "sources unchanged")

    // Imported identities use the daemon; imported receipt states survive.
    const states = rows(home, "select m.body, r.state from receipts r join messages m on m.id = r.message_id order by m.body")
    assert.deepEqual(states, [{ body: "already read", state: "acked" }, { body: "still unread", state: "unread" }])
    const sent = await tttAs(home, "Work:A", "send", "B", "--no-reply", "--", "after import")
    assert.equal(sent.code, 0, sent.stderr)
    const read = await tttAs(home, "Work:B", "read")
    assert.match(read.stdout, /still unread[\s\S]*after import/)
    const [latest] = rows(home, "select id from messages where body = 'after import'") as { id: string }[]
    assert.equal((await tttAs(home, "Work:B", "ack", latest?.id ?? "")).code, 0)
    assert.deepEqual(rows(home, "select r.state from receipts r join messages m on m.id = r.message_id where m.body = 'after import'"), [{ state: "acked" }])

    // A newer daemon write blocks force; a running daemon blocks migrate entirely.
    assert.match((await ttt(home, "migrate", "--force")).stderr, /stop the daemon before migrating/)
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    const refused = await ttt(home, "migrate", "--force")
    assert.deepEqual([refused.code, /force refused/.test(refused.stderr)], [1, true], refused.stderr)

    // --backup without consent (no TTY) archives and keeps sources; --cleanup is the consent.
    await rm(join(home, "ttt.sqlite"))
    await rm(join(home, "config.jsonc"), { force: true })
    const backup = await ttt(home, "migrate", "--backup")
    assert.equal(backup.code, 0, backup.stderr)
    assert.match(backup.stdout, /archive \S+\.zip \(\d+ entries/)
    assert.deepEqual(Object.fromEntries(Object.entries(await tree(home)).filter(([path]) => path in sources)), sources)
    await rm(join(home, "ttt.sqlite"))
    await rm(join(home, "config.jsonc"), { force: true })
    const cleaned = await ttt(home, "migrate", "--cleanup")
    assert.equal(cleaned.code, 0, cleaned.stderr)
    assert.match(cleaned.stdout, /removed boards, settings\.json/)
    assert.equal(Object.keys(await tree(home)).some((path) => path.startsWith("boards/") || path === "settings.json"), false)
  } finally {
    await dispose(home)
  }
})

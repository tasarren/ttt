import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { readMessagePayload } from "@ttt/cli-kit"
import { COMMAND_USAGE } from "../src/commands/usage.ts"
import { dispose, seededHome, ttt as daemonTtt, tttAs } from "./fixtures/daemon.ts"

const homes: string[] = []
afterAll(async() => { for (const dir of homes) await rm(dir, { recursive: true, force: true }) })
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ttt-unit-"))
  homes.push(dir)
  return dir
}

const exec = promisify(execFile)
const CLI = new URL("../src/ttt.ts", import.meta.url).pathname
type ExecError = { code?: number; stderr?: string; message: string }
const cli = (home: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ stdout: string; stderr: string }> =>
  exec(process.execPath, [CLI, ...args], { env: { ...process.env, TTT_HOME: home, PATH: "", TMUX: "", TMUX_PANE: "", ...env } })
const refused = (code: number, pattern: RegExp) => (error: ExecError): boolean => (error.code ?? 2) === code && pattern.test(error.stderr ?? error.message)

test("every root command and nested tmux verb answers --help locally without a runtime", async() => {
  const home = await scratch()
  await writeFile(join(home, "config.jsonc"), "{ oops", "utf8")
  const before = (await readdir(home)).sort()
  const verbs = ["create", "capture", "save", "restore", "layout", "record", "doctor", "tree", "close", "respawn", "type", "press", "wait"]
  for (const args of [...[...Object.keys(COMMAND_USAGE), "join"].map((c) => [c]), ...verbs.map((v) => ["tmux", v])]) {
    const out = await cli(home, {}, ...args, "--help")
    assert.match(out.stdout, new RegExp(`^usage: ttt ${args.join(" ")}(?: |\\n)`), args.join(" "))
    assert.equal(out.stderr, "", args.join(" "))
  }
  for (const verb of [["teammate", "list"], ["teammate", "rename"], ["session", "create"], ["session", "list"]]) assert.match((await cli(home, {}, ...verb, "--help")).stdout, new RegExp(`^usage: ttt ${verb.join(" ")}[^\\n]*\\n$`))
  assert.equal((await cli(home, {}, "--version")).stdout, `${JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version}\n`, "--version needs no caller")
  // Trust boundaries kept from the dropped unit tests: a malformed config refuses with its offset; removed
  // commands are unknown; a caller with no pane or chat refuses before any store exists.
  await assert.rejects(cli(home, {}, "config", "validate"), refused(2, /config\.jsonc: .* at offset/))
  for (const removed of [["broadcast", "B"], ["inbox"], ["B", "--", "x"]]) await assert.rejects(cli(home, {}, ...removed), refused(2, /unknown command/))
  // `-- --help` is body data, not a help request: the send reaches caller resolution.
  for (const body of ["x", "--help"]) {
    await assert.rejects(cli(await scratch(), {}, "send", "B", "--", body), refused(2, /ttt needs a registered tmux pane or a joined chat/))
  }
  await assert.rejects(cli(home, {}, "send", "--bogus", "B"), refused(2, /unknown option/))
  assert.deepEqual((await readdir(home)).sort(), before, "help and refusals write nothing")
  assert.equal((await readMessagePayload({ reply: true }, ["--help"])).body, "--help")
})

const CAROL = "00000000-0000-4000-8000-000000000004"
const BETA = "00000000-0000-4000-8000-000000000011"
const DANA = "00000000-0000-4000-8000-000000000012"
const AT = "2026-10-23T12:00:00.000Z"

/** One extra teammate in the seeded Alpha session and a second session with its own teammate. */
function seedThreads(home: string): void {
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  try {
    db.exec(`insert into sessions values ('${BETA}','Beta','beta','${AT}');
      insert into teammates (id,session_id,name,name_key,origin,created_at) values
        ('${CAROL}','00000000-0000-4000-8000-000000000001','Carol','carol','tmux','${AT}'),
        ('${DANA}','${BETA}','Dana','dana','tmux','${AT}')`)
  } finally { db.close() }
}
/** The stored ID behind the short one a send printed (`queued T20261023-1.1 -> Bob`). */
function messageIdOf(run: { stdout: string; stderr: string }, home: string): string {
  const [, ref, seq] = /(T\d{8}-\d+)\.(\d+)/.exec(run.stdout) ?? assert.fail(`${run.stdout}${run.stderr}`)
  return queryDb<{ id: string }>(home, "select m.id from messages m join threads t on t.id = m.thread_id where t.ref = ? and m.thread_seq = ?", ref!, seq!)[0]!.id
}
function queryDb<T>(home: string, sqlText: string, ...params: string[]): T[] {
  const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
  try { return db.prepare(sqlText).all(...params) as T[] } finally { db.close() }
}
type Threads = { session: string; threads: { threadId: string; fallback: string | null; stale: boolean }[]; remaining: number; total: number }
/** `ttt threads ... --json` as Alice, or the given caller. */
async function threads(home: string, ...args: string[]): Promise<Threads> { return JSON.parse((await tttAs(home, "Alpha:Alice", "threads", ...args, "--json")).stdout) as Threads }
const ids = (listed: Threads): string[] => listed.threads.map((thread) => thread.threadId)
const caller = (home: string, who: string) => (...args: string[]) => tttAs(home, who, ...args)
function threadState(home: string, id: string): { state: string; subject: string | null } | undefined {
  return queryDb<{ state: string; subject: string | null }>(home, "select state, subject from threads where id = ?", id)[0]
}

test("ACC-42 thread list: filters, paging, JSON, untitled fallback and receipt neutrality", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const [alice, dana] = [caller(home, "Alpha:Alice"), caller(home, "Beta:Dana")]
    const plan = messageIdOf(await alice("thread", "new", "Plan", "--with", "Bob", "--", "root"), home)
    const loose = messageIdOf(await alice("send", "Bob", "--", "untitled first line"), home)
    const beta = messageIdOf(await dana("thread", "new", "Beta plan", "--with", "Alpha:Alice", "--", "other"), home)
    const receipts = () => queryDb(home, "select message_id, recipient_id, state from receipts order by message_id, recipient_id")
    const before = receipts()
    const listed = await threads(home)
    assert.deepEqual([listed.session, listed.total, listed.remaining, ids(listed)], ["Alpha", 2, 0, [loose, plan]], "newest activity first")
    assert.deepEqual(listed.threads.find((thread) => thread.threadId === loose)?.fallback, "untitled first line")
    assert.match((await alice("threads")).stdout, /untitled: untitled first line/)
    assert.deepEqual(ids(await threads(home, "--session", "Beta")), [beta])
    for (const [flag, value, expected] of [["--with", "Bob", [loose, plan]], ["--with", "Alice", [loose, plan]], ["--with", "Carol", []],
      ["--op", "Alice", [loose, plan]], ["--op", "Bob", []], ["--state", "open", [loose, plan]]] as const) {
      assert.deepEqual(ids(await threads(home, flag, value)), [...expected], `${flag} ${value}`)
    }
    const page = await threads(home, "--max", "1")
    assert.deepEqual([page.threads.length, page.remaining], [1, 1])
    assert.equal((await dana("thread", beta, "--close")).code, 0)
    assert.deepEqual(ids(await threads(home, "--session", "Beta", "--state", "closed")), [beta])
    await daemonTtt(home, "daemon", "stop")
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    try {
      db.prepare("update messages set created_at = ? where thread_id = ?").run("2020-01-01T00:00:00.000Z", loose)
      db.prepare("update threads set created_at = ? where id = ?").run("2020-01-01T00:00:00.000Z", loose)
    } finally { db.close() }
    assert.deepEqual((await threads(home, "--state", "stale")).threads.map((thread) => [thread.threadId, thread.stale]), [[loose, true]])
    assert.deepEqual(receipts(), before, "thread lists change no receipt")
    // Plain sends reuse the open unnamed thread with exactly these participants; a different set opens a new one.
    const again = messageIdOf(await alice("send", "Bob", "--", "same pair"), home)
    const group = messageIdOf(await alice("send", "Bob", "Carol", "--", "group"), home)
    const thread = (id: string): string => queryDb<{ t: string }>(home, "select thread_id as t from messages where id = ?", id)[0]!.t
    assert.deepEqual([thread(again), thread(group) === loose], [loose, false])
    // Idle threads close by themselves after 24 h unless a reply is owed; a one-message FYI is not open work.
    const fyi = messageIdOf(await alice("send", "Carol", "--no-reply", "--", "fyi"), home)
    assert.equal(ids(await threads(home, "--state", "open")).includes(fyi), false)
    await caller(home, "Alpha:Bob")("thread", plan, "reply", "--no-reply", "--", "noted")
    await daemonTtt(home, "daemon", "stop")
    const old = new DatabaseSync(join(home, "ttt.sqlite"))
    try {
      old.prepare("update messages set created_at = ? where thread_id in (?, ?)").run("2020-01-02T00:00:00.000Z", plan, group)
      old.prepare("update threads set created_at = ? where id in (?, ?)").run("2020-01-02T00:00:00.000Z", plan, group)
    } finally { old.close() }
    assert.equal((await caller(home, "Alpha:Carol")("read")).code, 0)
    assert.deepEqual([threadState(home, plan)?.state, threadState(home, group)?.state], ["closed", "open"], "the group still owes Alice two replies")
  } finally { await dispose(home) }
})

test("ACC-43 closed threads: participant authority, THREAD_CLOSED and reply --reopen", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const [alice, bob, carol] = ["Alice", "Bob", "Carol"].map((name) => caller(home, `Alpha:${name}`)) as [ReturnType<typeof caller>, ReturnType<typeof caller>, ReturnType<typeof caller>]
    const id = messageIdOf(await alice("thread", "new", "Lifecycle", "--with", "Bob", "--", "root"), home)
    const count = (): number => queryDb<{ n: number }>(home, "select count(*) as n from messages where thread_id = ?", id)[0]!.n
    const before = count()
    const outsider = await carol("thread", id, "--close")
    assert.deepEqual([outsider.code, /NOT_PARTICIPANT/.test(outsider.stderr)], [1, true])
    assert.equal((await alice("thread", id, "--close")).code, 0)
    const refused = await bob("thread", id, "reply", "--", "closed reply")
    assert.deepEqual([refused.code, /THREAD_CLOSED/.test(refused.stderr)], [1, true])
    assert.equal(count(), before, "a refused closed reply adds no message")
    assert.equal((await bob("thread", id, "reply", "--reopen", "--", "reopened reply")).code, 0)
    assert.equal(threadState(home, id)?.state, "open")
    assert.equal((await alice("thread", id, "add", "Carol")).code, 0)
    assert.equal((await carol("thread", id, "reply", "--all", "--", "Carol joins")).code, 0)
    assert.equal(queryDb<{ n: number }>(home, "select count(*) as n from message_recipients a join messages m on m.id = a.message_id where m.body = 'Carol joins'")[0]!.n, 2)
    assert.equal((await carol("thread", id, "--close")).code, 0)
    assert.equal((await alice("thread", id, "--name", "Renamed")).code, 0)
    assert.equal(threadState(home, id)?.subject, "Renamed")
  } finally { await dispose(home) }
})

test("ACC-44 close and reply race 8 times with one valid order", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const [alice, bob] = [caller(home, "Alpha:Alice"), caller(home, "Alpha:Bob")]
    assert.equal((await daemonTtt(home, "daemon", "start")).code, 0)
    for (let run = 0; run < 8; run++) {
      const id = messageIdOf(await alice("thread", "new", `race ${String(run)}`, "--with", "Bob", "--", "root"), home)
      const [closed, replied] = await Promise.all([alice("thread", id, "--close"), bob("thread", id, "reply", "--", "answer")])
      assert.equal(closed.code, 0, closed.stderr)
      const replyWon = replied.code === 0
      if (!replyWon) assert.deepEqual([replied.code, /THREAD_CLOSED/.test(replied.stderr)], [1, true])
      const replies = queryDb<{ n: number }>(home, "select count(*) as n from messages where thread_id = ? and body = 'answer'", id)[0]!.n
      assert.equal(replies, replyWon ? 1 : 0, `run ${String(run)} has exactly one order`)
      assert.equal(threadState(home, id)?.state, "closed", `run ${String(run)} ends closed`)
    }
  } finally { await dispose(home) }
})

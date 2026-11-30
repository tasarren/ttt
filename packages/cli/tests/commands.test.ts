import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Readable } from "node:stream"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../src/args.ts"
import { COMMAND_USAGE } from "../src/commands/usage.ts"
import { generateSeatName, generateWindowName } from "../src/commands/tmux/names.ts"
import { parseHarnesses } from "../src/harnesses.ts"
import { parseLayout } from "../src/layout.ts"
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

test("message arguments: terminator, payload sources, conflicts and bounds", async() => {
  assert.deepEqual(splitAtTerminator(["B", "--urgent", "--", "hi", "--there"]), { head: ["B", "--urgent"], body: ["hi", "--there"] })
  assert.throws(() => parseCommandArgs(["--bogus"], MESSAGE_OPTIONS), (error: { exitCode?: number }) => error.exitCode === 2)
  const values = (...args: string[]) => parseCommandArgs(args, MESSAGE_OPTIONS).values
  const inline = await readMessagePayload(values("--urgent", "--subject", "launch", "--ttl", "60"), ["a", "b"])
  assert.deepEqual([inline.body, inline.priority, inline.subject, inline.ttlMs], ["a b", "urgent", "launch", 60_000])
  assert.equal((await readMessagePayload(values(), undefined, Readable.from(["piped ", "text\n"]))).body, "piped text")
  const file = join(await scratch(), "body.txt")
  await writeFile(file, "from file\n\n")
  await assert.rejects(readMessagePayload(values("--file", file), ["x"]), /cannot combine/)
  await assert.rejects(readMessagePayload(values(), ["  "]), /empty/)
  await assert.rejects(readMessagePayload(values("--ttl", "1.5"), ["hi"]), /--ttl must be/)
})

test("harness, layout, window and seat name parsing", async() => {
  assert.deepEqual([generateWindowName("claude", new Set(["CLAUDE-2"])), generateSeatName("REVIEWER", new Set(["REVIEWER-2"]))], ["CLAUDE-1", "REVIEWER-3"])
  const parsed = parseHarnesses({ claude: { default: true }, codex: { ready: "custom" }, gemini: { bin: "gemini", ready: "Type" } }, "/x.jsonc")
  assert.deepEqual([parsed.defaultName, parsed.declared["claude"]!.bin, parsed.declared["codex"]!.note], ["claude", "claude", undefined])
  assert.throws(() => parseHarnesses({ claude: {}, codex: {} }, "/x.jsonc"), /0 marked default/)
  assert.throws(() => parseHarnesses({ gemini: { default: true } }, "/x.jsonc"), /harnesses\.gemini\.bin is required/)
  const file = "layouts/team.jsonc"
  const layout = parseLayout("{ // c\n \"version\": 1, \"cwd\": \"~/p\", \"windows\": [{ \"name\": \"LEAD\" },], }", file)
  assert.deepEqual(layout.windows[0], { name: "LEAD", panes: [{ command: null, agent: true }] })
  assert.ok(!layout.cwd!.startsWith("~"))
  assert.throws(() => parseLayout("{\"version\": 1, \"windows\": [{\"name\": \"A\", \"panes\": [{}, {}]}]}", file),
    (error: { exitCode?: number; message: string }) => error.exitCode === 2 && /team\.jsonc.*has 2 panes but no layout string/.test(error.message))
  assert.throws(() => parseLayout("{\"version\": 1, \"windows\": [{\"name\": \"A\", \"layout\": \"aaaa,80x24,0,0{40x24,0,0,0,39x24,41,0,1}\", \"panes\": [{\"agent\": true}, {\"agent\": \"A\"}]}]}", file), /seats agent "A" twice/)
})

test("caller selection and exit codes refuse before any registration", async() => {
  const home = await scratch()
  const env = { PATH: "", TMUX: "", TMUX_PANE: "" }
  for (const removed of [["--from", "A", "send"], ["broadcast", "B"], ["inbox"], ["status", "M"], ["rename", "X"], ["B", "--", "x"]]) {
    await assert.rejects(cli(home, env, ...removed), refused(2, new RegExp(`^ttt: unknown command: ${removed[0]!} \\(see: ttt --help\\)\\n$`)))
  }
  for (const verb of ["setup", "windows", "panes", "layouts", "interrupt", "popup", "flash"]) {
    await assert.rejects(cli(home, env, "tmux", verb), refused(2, new RegExp(`unknown tmux verb: ${verb}`)))
  }
  assert.match((await cli(home, env, "help", "admin")).stdout, /ttt daemon start\|status\|stop\|restart/)
  await assert.rejects(cli(home, env, "send", "B", "--", "x"), refused(2, /ttt needs a registered tmux pane or a joined chat; run ttt join/))
  assert.equal(existsSync(join(home, "ttt.sqlite")), false, "no store, so no registration")
})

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
  assert.equal((await cli(home, {}, "--version")).stdout, `${JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version}\n`, "--version needs no caller")
  assert.deepEqual((await readdir(home)).sort(), before, "help writes nothing")
  assert.deepEqual(splitAtTerminator(["B", "--", "--help"]), { head: ["B"], body: ["--help"] }, "send treats -- --help as body data")
  assert.equal((await readMessagePayload(parseCommandArgs([], MESSAGE_OPTIONS).values, ["--help"])).body, "--help")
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
function messageIdOf(run: { stdout: string }): string {
  return /ttt-\d{8}-\d{6}-[0-9a-f]{8}/.exec(run.stdout)?.[0] ?? assert.fail(run.stdout)
}
function queryDb<T>(home: string, sqlText: string, ...params: string[]): T[] {
  const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
  try { return db.prepare(sqlText).all(...params) as T[] } finally { db.close() }
}
function threadState(home: string, id: string): { state: string; subject: string | null } | undefined {
  return queryDb<{ state: string; subject: string | null }>(home, "select state, subject from threads where id = ?", id)[0]
}

test("ACC-42 thread list: filters, paging, JSON, untitled fallback and receipt neutrality", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const alice = (...args: string[]) => tttAs(home, "Alpha:Alice", ...args)
    const dana = (...args: string[]) => tttAs(home, "Beta:Dana", ...args)
    const plan = messageIdOf(await alice("send", "Bob", "--subject", "Plan", "--", "root"))
    const loose = messageIdOf(await alice("send", "Bob", "--", "untitled first line"))
    const beta = messageIdOf(await dana("send", "Alpha:Alice", "--subject", "Beta plan", "--", "other"))
    const receipts = queryDb<{ message_id: string; recipient_id: string; state: string }>(home, "select message_id, recipient_id, state from receipts order by message_id, recipient_id")
    const listed = JSON.parse((await alice("threads", "--json")).stdout) as { session: string; threads: { threadId: string; subject: string | null; fallback: string | null; state: string; stale: boolean; unread: number }[]; remaining: number; total: number }
    assert.deepEqual([listed.session, listed.total, listed.remaining], ["Alpha", 2, 0])
    assert.deepEqual(listed.threads.map((thread) => thread.threadId), [loose, plan], "newest activity first")
    assert.deepEqual(listed.threads.find((thread) => thread.threadId === loose)?.fallback, "untitled first line")
    assert.match((await alice("threads")).stdout, /untitled: untitled first line/)
    assert.deepEqual((JSON.parse((await alice("threads", "--session", "Beta", "--json")).stdout) as { threads: { threadId: string }[] }).threads.map((thread) => thread.threadId), [beta])
    for (const [flag, value, expected] of [["--with", "Bob", [loose, plan]], ["--with", "Alice", [loose, plan]], ["--with", "Carol", []],
      ["--op", "Alice", [loose, plan]], ["--op", "Bob", []], ["--state", "open", [loose, plan]]] as const) {
      const out = JSON.parse((await alice("threads", flag, value, "--json")).stdout) as { threads: { threadId: string }[] }
      assert.deepEqual(out.threads.map((thread) => thread.threadId), [...expected], `${flag} ${value}`)
    }
    const page = JSON.parse((await alice("threads", "--max", "1", "--json")).stdout) as { threads: unknown[]; remaining: number }
    assert.deepEqual([page.threads.length, page.remaining], [1, 1])
    assert.equal((await dana("thread", beta, "--close")).code, 0)
    assert.deepEqual((JSON.parse((await alice("threads", "--session", "Beta", "--state", "closed", "--json")).stdout) as { threads: { threadId: string }[] }).threads.map((thread) => thread.threadId), [beta])
    await daemonTtt(home, "daemon", "stop")
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    try {
      db.prepare("update messages set created_at = ? where thread_id = ?").run("2020-01-01T00:00:00.000Z", loose)
      db.prepare("update threads set created_at = ? where id = ?").run("2020-01-01T00:00:00.000Z", loose)
    } finally { db.close() }
    const stale = JSON.parse((await alice("threads", "--state", "stale", "--json")).stdout) as { threads: { threadId: string; stale: boolean }[] }
    assert.deepEqual(stale.threads.map((thread) => [thread.threadId, thread.stale]), [[loose, true]])
    assert.deepEqual(queryDb<{ message_id: string; recipient_id: string; state: string }>(home, "select message_id, recipient_id, state from receipts order by message_id, recipient_id"), receipts, "thread lists change no receipt")
  } finally { await dispose(home) }
})

test("ACC-43 closed threads: participant authority, THREAD_CLOSED and reply --reopen", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const alice = (...args: string[]) => tttAs(home, "Alpha:Alice", ...args)
    const bob = (...args: string[]) => tttAs(home, "Alpha:Bob", ...args)
    const carol = (...args: string[]) => tttAs(home, "Alpha:Carol", ...args)
    const id = messageIdOf(await alice("send", "Bob", "--subject", "Lifecycle", "--", "root"))
    const count = (): number => queryDb<{ n: number }>(home, "select count(*) as n from messages where thread_id = ?", id)[0]!.n
    const before = count()
    const outsider = await carol("thread", id, "--close")
    assert.deepEqual([outsider.code, /NOT_PARTICIPANT/.test(outsider.stderr)], [1, true])
    assert.equal((await alice("thread", id, "--close")).code, 0)
    const refused = await bob("reply", id, "--", "closed reply")
    assert.deepEqual([refused.code, /THREAD_CLOSED/.test(refused.stderr)], [1, true])
    assert.equal(count(), before, "a refused closed reply adds no message")
    assert.equal((await bob("reply", id, "--reopen", "--", "reopened reply")).code, 0)
    assert.equal(threadState(home, id)?.state, "open")
    assert.equal((await carol("reply", id, "--", "Carol joins")).code, 0)
    assert.equal((await carol("thread", id, "--close")).code, 0)
    assert.equal((await alice("thread", id, "--title", "Renamed")).code, 0)
    assert.equal(threadState(home, id)?.subject, "Renamed")
  } finally { await dispose(home) }
})

test("ACC-44 close and reply race 8 times with one valid order", { timeout: 120_000 }, async() => {
  const { home } = await seededHome()
  try {
    seedThreads(home)
    const alice = (...args: string[]) => tttAs(home, "Alpha:Alice", ...args)
    const bob = (...args: string[]) => tttAs(home, "Alpha:Bob", ...args)
    assert.equal((await daemonTtt(home, "daemon", "start")).code, 0)
    for (let run = 0; run < 8; run++) {
      const id = messageIdOf(await alice("send", "Bob", "--subject", `race ${String(run)}`, "--", "root"))
      const [closed, replied] = await Promise.all([alice("thread", id, "--close"), bob("reply", id, "--", "answer")])
      assert.equal(closed.code, 0, closed.stderr)
      const replyWon = replied.code === 0
      if (!replyWon) assert.deepEqual([replied.code, /THREAD_CLOSED/.test(replied.stderr)], [1, true])
      const replies = queryDb<{ n: number }>(home, "select count(*) as n from messages where thread_id = ? and body = 'answer'", id)[0]!.n
      assert.equal(replies, replyWon ? 1 : 0, `run ${String(run)} has exactly one order`)
      assert.equal(threadState(home, id)?.state, "closed", `run ${String(run)} ends closed`)
    }
  } finally { await dispose(home) }
})

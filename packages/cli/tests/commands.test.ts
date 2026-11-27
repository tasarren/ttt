import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Readable } from "node:stream"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../src/args.ts"
import { COMMAND_USAGE } from "../src/commands/usage.ts"
import { filterAround, normalizePane } from "../src/commands/capture.ts"
import { withBareValues } from "../src/commands/tmux/lifecycle.ts"
import { generateSeatName, generateWindowName } from "../src/commands/tmux/names.ts"
import { descendantCommand } from "../src/commands/tmux/save.ts"
import { parseHarnesses, shippedHarnesses } from "../src/harnesses.ts"
import { listLayouts, parseLayout, readLayout, writeLayout } from "../src/layout.ts"
import { SkillState, skillInstalls } from "../src/skill-status.ts"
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
  assert.deepEqual(withBareValues(["--pane", "--in", "A", "--harness"]), ["--pane=", "--in", "A", "--harness="])
})

test("formatters: capture chrome and context, generated names", () => {
  assert.equal(normalizePane("\u2501\u2501\u2501\n\u2503  spaced body  \u2503\n\n\n| a | b |\n"), "spaced body\n\n| a | b |\n")
  assert.equal(filterAround("HIT\na\nb\nc\nHIT\n", "HIT", 1), "HIT\na\n--\nc\nHIT\n")
  assert.equal(generateWindowName("claude", new Set(["CLAUDE-2"])), "CLAUDE-1")
  assert.equal(generateSeatName("REVIEWER", new Set(["REVIEWER-2"])), "REVIEWER-3")
})

test("harness and layout parsing, layout files, saver-free process tree", async() => {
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
  const dir = await scratch()
  await writeLayout(dir, "team", layout, { force: false })
  await assert.rejects(writeLayout(dir, "team", layout, { force: false }), /already exists; pass --force/)
  assert.deepEqual([await readLayout(dir, "team"), await listLayouts(dir)], [layout, ["team"]])
  await assert.rejects(readLayout(dir, "../etc"), /layout name may contain only/)
  const rows = [{ pid: 100, ppid: 1, args: "bash" }, { pid: 200, ppid: 100, args: "bash /bin/codex resume PLANNER" },
    { pid: 300, ppid: 100, args: "sleep 3600 --a-much-longer-argument-string-than-the-harness" }, { pid: 900, ppid: 100, args: "node ttt.ts tmux save x" }]
  assert.equal(descendantCommand(rows, 100, 900, shippedHarnesses()), "bash /bin/codex resume PLANNER")
})

test("skill installs are reported read-only per harness", async() => {
  const dir = await scratch()
  const checkout = join(dir, "checkout")
  await mkdir(checkout)
  await writeFile(join(checkout, "SKILL.md"), "---\nname: ttt\nversion: 9.9.9\n---\n")
  await mkdir(join(dir, ".agents", "skills"), { recursive: true })
  await symlink(checkout, join(dir, ".agents", "skills", "ttt"))
  await mkdir(join(dir, ".codex", "skills"), { recursive: true })
  await symlink(join(dir, "gone"), join(dir, ".codex", "skills", "ttt"))
  const by = new Map((await skillInstalls(dir)).map((install) => [install.harness, install]))
  assert.deepEqual([by.get("universal")?.state, by.get("universal")?.version, by.get("codex")?.state, by.get("opencode")?.state],
    [SkillState.Symlink, "9.9.9", SkillState.Broken, SkillState.Missing])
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

test("a refused send leaves no stamp; a committed send stamps the caller after commit", { timeout: 120_000 }, async() => {
  const socket = `ttt-cli-proof-${process.pid}`
  const home = await scratch()
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args])).stdout.trim()
  try {
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "sh")
    await tmux("new-window", "-d", "-t", "A:", "-n", "B", "sh")
    await tmux("set-option", "-p", "-t", "A:B", "@ttt_agent", "B")
    const caller = await tmux("display-message", "-p", "-t", "A:A", "#{pane_id}")
    const socketPath = await tmux("display-message", "-p", "#{socket_path}")
    const env = { TMUX: `${socketPath},0,0`, TMUX_PANE: caller, PATH: process.env["PATH"] ?? "" }
    await assert.rejects(cli(home, env, "send", "ZZZ", "--", "x"), refused(1, /unknown target: ZZZ/))
    assert.equal(await tmux("display-message", "-p", "-t", caller, "#{@ttt_agent}"), "", "a refused command never stamps the seat")
    assert.match((await cli(home, env, "send", "B", "--", "hello")).stdout, /^queued ttt-/)
    assert.equal(await tmux("display-message", "-p", "-t", caller, "#{@ttt_agent}"), "A", "the committed caller is stamped")
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

test("every root command answers --help locally without a runtime", async() => {
  const home = await scratch()
  await writeFile(join(home, "config.jsonc"), "{ oops", "utf8")
  const before = (await readdir(home)).sort()
  for (const command of [...Object.keys(COMMAND_USAGE), "join"]) {
    const out = await cli(home, { PATH: "", TMUX: "", TMUX_PANE: "" }, command, "--help")
    assert.match(out.stdout, /^usage: ttt /, command)
    assert.equal(out.stderr, "", command)
  }
  assert.equal((await cli(home, { PATH: "", TMUX: "", TMUX_PANE: "" }, "--version")).stdout, `${JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version}\n`, "--version needs no caller")
  assert.deepEqual((await readdir(home)).sort(), before, "help writes nothing")
  assert.deepEqual(splitAtTerminator(["ack", "M", "--", "--help"]).body, ["--help"])
  assert.deepEqual(splitAtTerminator(["B", "--", "--help"]), { head: ["B"], body: ["--help"] }, "send treats -- --help as body data")
  assert.equal((await readMessagePayload(parseCommandArgs([], MESSAGE_OPTIONS).values, ["--help"])).body, "--help")
})

test("every nested tmux verb answers --help locally without a runtime", async() => {
  const home = await scratch()
  await writeFile(join(home, "config.jsonc"), "{ oops", "utf8")
  const before = (await readdir(home)).sort()
  const verbs = ["create", "capture", "save", "restore", "layout", "record", "doctor", "tree", "close", "respawn", "type", "press", "wait"]
  for (const verb of verbs) {
    const out = await cli(home, { PATH: "", TMUX: "", TMUX_PANE: "" }, "tmux", verb, "--help")
    assert.match(out.stdout, new RegExp(`^usage: ttt tmux ${verb}(?: |\\n)`), verb)
    assert.equal(out.stderr, "", verb)
  }
  assert.deepEqual((await readdir(home)).sort(), before, "nested help writes nothing")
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

test("qualified targets and reply keep the original cross-session audience", { timeout: 120_000 }, async() => {
  const socket = `ttt-cli-cross-${process.pid}`
  const home = await scratch()
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args])).stdout.trim()
  try {
    for (const session of ["A", "B"]) await tmux("-f", "/dev/null", "new-session", "-d", "-s", session, "-n", "MAIN", "sh")
    const pane = async(session: string): Promise<string> => tmux("display-message", "-p", "-t", `${session}:MAIN`, "#{pane_id}")
    const socketPath = await tmux("display-message", "-p", "#{socket_path}")
    const as = (session: string, paneId: string) => ({ TMUX: `${socketPath},0,0`, TMUX_PANE: paneId, PATH: process.env["PATH"] ?? "" })
    const a = await pane("A")
    const b = await pane("B")
    assert.match((await cli(home, as("A", a), "read")).stdout, /no unread messages/)
    await cli(home, as("B", b), "read")
    const sent = await cli(home, as("A", a), "send", "B:MAIN", "--", "root")
    const id = /ttt-\d{8}-\d{6}-[0-9a-f]+/.exec(sent.stdout)?.[0] ?? assert.fail(sent.stdout)
    assert.match((await cli(home, as("B", b), "read")).stdout, /root/)
    assert.match((await cli(home, as("B", b), "reply", id, "--", "answer")).stdout, /^queued ttt-/)
    assert.match((await cli(home, as("B", b), "read")).stdout, /no unread messages/, "the reply never reaches a same-named bystander")
    const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
    try {
      const rows = db.prepare(`select s.name as session from messages m join message_recipients r on r.message_id = m.id
        join teammates t on t.id = r.teammate_id join sessions s on s.id = t.session_id where m.body = 'answer'`).all()
      assert.deepEqual(rows.map((row) => ({ session: (row as { session: string }).session })), [{ session: "A" }], "the reply audience is A:MAIN, not B:MAIN")
    } finally { db.close() }
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

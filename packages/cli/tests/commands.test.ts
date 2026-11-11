import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Readable } from "node:stream"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { BOARD_VERSION, MessageKind } from "@ttt/board"
import type { BoardMessage } from "@ttt/board"

import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../src/args.ts"
import { COMMAND_USAGE } from "../src/commands/usage.ts"
import { filterAround, normalizePane } from "../src/commands/capture.ts"
import { formatBatch, formatHeaders, formatThread } from "../src/commands/inbox.ts"
import { withBareValues } from "../src/commands/tmux/lifecycle.ts"
import { generateSeatName, generateWindowName } from "../src/commands/tmux/names.ts"
import { descendantCommand } from "../src/commands/tmux/save.ts"
import { parseHarnesses, shippedHarnesses } from "../src/harnesses.ts"
import { listLayouts, parseLayout, readLayout, writeLayout } from "../src/layout.ts"
import { SkillState, skillInstalls } from "../src/skill-status.ts"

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
function rows(home: string, table: string): number {
  const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
  try { return (db.prepare(`select count(*) as total from ${table}`).get() as { total: number }).total } finally { db.close() }
}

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

test("formatters: capture chrome and context, inbox reply obligations, generated names", () => {
  assert.equal(normalizePane("\u2501\u2501\u2501\n\u2503  spaced body  \u2503\n\n\n| a | b |\n"), "spaced body\n\n| a | b |\n")
  assert.equal(filterAround("HIT\na\nb\nc\nHIT\n", "HIT", 1), "HIT\na\n--\nc\nHIT\n")
  const message = (overrides: Partial<BoardMessage> = {}): BoardMessage => ({ boardVersion: BOARD_VERSION, messageId: "ttt-20260902-120000-aaaaaaaa",
    threadId: "ttt-20260902-120000-aaaaaaaa", kind: MessageKind.Message, timestamp: "2026-09-02T12:00:00.000Z", from: "A", recipients: ["B"],
    replyExpected: true, priority: "normal", body: "first line\nsecond line\n", ...overrides })
  assert.match(formatBatch([message()], 3, false), /reply: ttt reply ttt-20260902-120000-aaaaaaaa -- 'MESSAGE'[^]*1 message shown, 3 unread messages still unread\./)
  assert.doesNotMatch(formatHeaders([message({ replyExpected: false })], 1), /second line/)
  assert.match(formatThread([message({ subject: "launch" })], ["A", "B"]), /topic: launch members: A, B/)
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
  assert.throws(() => parseLayout("{\"version\": 1, \"windows\": [{\"name\": \"A\", \"panes\": [{\"agent\": \"A\"}]}]}", file), /seats agent "A" twice/)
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
  await assert.rejects(cli(home, env, "--as", "A:MAIN", "read"), refused(1, /unknown teammate: A:MAIN/))
  await assert.rejects(cli(home, env, "--from", "A", "send", "B", "--", "x"), refused(2, /global --from was removed/))
  await assert.rejects(cli(home, env, "--session", "A", "send", "B", "--", "x"), refused(2, /local target option/))
  await assert.rejects(cli(home, env, "send", "B", "--", "x"), refused(2, /ttt must run inside tmux, or pass --as/))
  assert.deepEqual([rows(home, "sessions"), rows(home, "teammates"), rows(home, "runtime_bindings")], [0, 0, 0])
})

test("a refused send leaves no stamp; a committed send stamps the caller after commit", { timeout: 120_000 }, async() => {
  const socket = `ttt-cli-proof-${process.pid}`
  const home = await scratch()
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args])).stdout.trim()
  try {
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "sh")
    await tmux("new-window", "-d", "-t", "A:", "-n", "B", "sh")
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
  for (const command of Object.keys(COMMAND_USAGE)) {
    const out = await cli(home, { PATH: "", TMUX: "", TMUX_PANE: "" }, command, "--help")
    assert.match(out.stdout, /^usage: ttt /, command)
    assert.equal(out.stderr, "", command)
  }
  assert.deepEqual((await readdir(home)).sort(), before, "help writes nothing")
  assert.deepEqual(splitAtTerminator(["ack", "M", "--", "--help"]).body, ["--help"])
  assert.deepEqual(splitAtTerminator(["B", "--", "--help"]), { head: ["B"], body: ["--help"] }, "send treats -- --help as body data")
  assert.equal((await readMessagePayload(parseCommandArgs([], MESSAGE_OPTIONS).values, ["--help"])).body, "--help")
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

import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterAll, test } from "vitest"

import { BOARD_VERSION, Board, MessageKind, MessagePriority } from "@ttt/board"
import type { BoardMessage } from "@ttt/board"
import { Tmux } from "@ttt/tmux"

import { MESSAGE_OPTIONS, parseCommandArgs, readMessagePayload, splitAtTerminator } from "../src/args.ts"
import { filterAround, normalizePane } from "../src/commands/capture.ts"
import { formatBatch, formatHeaders, formatThread } from "../src/commands/inbox.ts"
import { notify } from "../src/commands/notify.ts"
import { withBareValues } from "../src/commands/tmux/lifecycle.ts"
import { generateSeatName, generateWindowName } from "../src/commands/tmux/names.ts"
import { descendantCommand } from "../src/commands/tmux/save.ts"
import { parseHarnesses, shippedHarnesses } from "../src/harnesses.ts"
import { listLayouts, parseLayout, readLayout, writeLayout } from "../src/layout.ts"
import { defaultSettings } from "../src/settings.ts"
import { SkillState, skillInstalls } from "../src/skill-status.ts"

const homes: string[] = []
afterAll(async() => { for (const dir of homes) await rm(dir, { recursive: true, force: true }) })
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ttt-unit-"))
  homes.push(dir)
  return dir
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

for (const action of ["arrival", "read"] as const) {
  test(`the screen-quiet gate holds no mailbox lock; delivery rechecks after ${action}`, async() => {
    const home = await scratch()
    const board = new Board({ sessionRoot: join(home, "boards", "work"), notifySeconds: 0, lock: { timeoutMs: 200, staleMs: 60_000 } })
    const options = { kind: MessageKind.Message, priority: MessagePriority.Normal, replyExpected: true }
    const first = await board.send("A", ["B"], "first", options)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pasted: string[] = []
    const tmux = new Tmux({ inputSettleMs: 0, postPasteMs: 0, enterPresses: 1, postSendMs: 0 }, async(args) => {
      if (args[0] === "list-windows") return "B\t@2\n"
      if (args[0] === "list-panes") return "work\tB\t@2\t%5\t1\t1234\tB\n"
      if (args[0] === "capture-pane") {
        entered.resolve()
        await release.promise
        return "steady"
      }
      if (args[0] === "set-buffer") pasted.push(args.at(-1)!)
      return ""
    })
    const delivering = notify(["--target", "B", "--token", first.notifications[0]!.token], { settings: defaultSettings(home), session: "work",
      senderName: "ttt", windowName: "ttt", senderId: "", senderPane: "", claimed: false, actor: undefined, via: "override", tmux, board, binPath: join(home, "none.mjs") })
    await entered.promise
    await board.ack("B", first.message.messageId, "done while screen busy")
    await board.send("A", ["B"], "second", options)
    if (action === "read") await board.read("B", { max: 10, peek: false, latest: false })
    release.resolve()
    await delivering
    assert.deepEqual(pasted, action === "arrival" ? ["ttt: 1 new from A(1); 1 unread. Run: ttt read"] : [])
  })
}

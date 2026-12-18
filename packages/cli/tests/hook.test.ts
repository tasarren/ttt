import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { PANE_BORDER_FORMAT } from "@ttt/tmux"

import { acquireOwnership } from "../src/daemon/ownership.ts"
import { connect, dispose, send, status, tempHome, ttt, tttAs, tttEnv } from "./fixtures/daemon.ts"
import type { Run } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const SOCKET = `ttt-hook-${process.pid}`
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const outside: NodeJS.ProcessEnv = { TMUX: "", TMUX_PANE: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", OPENCODE_SESSION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "" }
/** A pane in a new session on the test server, and the env a command run in it sees. */
async function shellPane(session: string): Promise<{ pane: string; inPane: NodeJS.ProcessEnv }> {
  await exec("tmux", ["-L", SOCKET, "-f", "/dev/null", "new-session", "-d", "-s", session, "-n", session, "dd of=/dev/null status=none"])
  const pane = (await exec("tmux", ["-L", SOCKET, "display-message", "-p", "-t", `${session}:${session}`, "#{pane_id}"])).stdout.trim()
  const path = (await exec("tmux", ["-L", SOCKET, "display-message", "-p", "#{socket_path}"])).stdout.trim()
  return { pane, inPane: { ...outside, TMUX: `${path},0,0`, TMUX_PANE: pane } }
}
/** Rows of a read-only query, each joined by spaces. */
function sql(home: string, query: string): string[] {
  const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
  try { return db.prepare(query).all().map((row) => Object.values(row).join(" ")) } finally { db.close() }
}
afterAll(async() => { await exec("tmux", ["-L", SOCKET, "kill-server"]).catch(() => undefined) })

/** `ttt hook HARNESS [--watch|--wake]` with hook JSON on stdin, as Claude and Codex run it. */
async function hook(home: string, env: NodeJS.ProcessEnv, harness: string, stdin: string): Promise<Run & { ms: number }> {
  const started = performance.now()
  const running = exec(process.execPath, [BIN, "hook", ...harness.split(" ")], { env: { ...process.env, TTT_HOME: home, ...env }, timeout: 30_000 })
  running.child.stdin!.end(stdin)
  const run = await running.then((done) => ({ code: 0, ...done }), (error: unknown) => error as Run)
  return { code: run.code, stdout: run.stdout, stderr: run.stderr, ms: performance.now() - started }
}

test("ACC-49/50 ttt hook prints one bounded notice for the resolved caller only, and never fails the prompt", async() => {
  const home = await tempHome()
  const { inPane } = await shellPane("A")
  const json = (id: string): string => JSON.stringify({ session_id: id, prompt: "hi" })
  const receipts = (): unknown => sql(home, "select message_id, recipient_id, state, read_at from receipts order by message_id")
  try {
    // An empty home holds no caller: a chat outside ttt gets nothing, no store is created and no daemon starts.
    assert.deepEqual(await hook(home, outside, "claude", json("b")).then((r) => [r.code, r.stdout, r.stderr]), [0, "", ""])
    assert.equal(existsSync(join(home, "ttt.sqlite")), false)
    assert.equal((await tttEnv(home, inPane, "whoami")).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "join", "Demo", "--name", "B")).code, 0)
    // The join left a title for the next prompt: once, with the old title kept; a rejoin title stays.
    const titled = await hook(home, outside, "claude", JSON.stringify({ session_id: "b", prompt: "hi", session_title: "Old talk" }))
    assert.match(titled.stdout, /^\{"hookSpecificOutput":\{"hookEventName":"UserPromptSubmit","sessionTitle":"B-\d{6}_\d{4}-Old talk"\}\}\n$/)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "join", "Demo", "--name", "B")).code, 0)
    assert.equal((await hook(home, outside, "claude", JSON.stringify({ session_id: "b", session_title: "b-1" }))).stdout, "")
    assert.equal((await tttEnv(home, { ...outside, CODEX_THREAD_ID: "x", CODEX_HOME: join(home, "none") }, "join", "Demo", "--name", "X")).code, 0)
    // OpenCode keeps a stable first line while joined, with or without mail, so its system prompt never changes.
    assert.equal((await tttEnv(home, { ...outside, OPENCODE_SESSION_ID: "o" }, "join", "Demo", "--name", "O")).code, 0)
    // The shipped plugin, run as OpenCode runs its context hook: mail goes to the tail, never into the system prompt.
    const shim = join(home, "bin")
    await mkdir(shim)
    await writeFile(join(shim, "ttt"), `#!/bin/sh\nTTT_HOME='${home}' exec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 })
    const plugin = ((await import(new URL("../../../opencode-plugin/index.mjs", import.meta.url).href)) as { default: { setup: (context: unknown) => Promise<void> } }).default
    let contextHook = (_event: unknown): Promise<void> => Promise.resolve()
    await plugin.setup({ session: { hook: (_kind: string, fn: typeof contextHook) => { contextHook = fn; return Promise.resolve() } } })
    type Event = { sessionID: string; system: { text: string }[]; messages: { role: string; content: { text?: string }[] }[] }
    const opencode = async(messages: Event["messages"]): Promise<Event> => {
      const event = { sessionID: "o", system: [], messages }
      const path = process.env["PATH"]
      process.env["PATH"] = `${shim}:${path}`
      try { await contextHook(event) } finally { process.env["PATH"] = path }
      return event
    }
    const quiet = await opencode([{ role: "user", content: [{ text: "hi" }] }])
    assert.deepEqual([quiet.system, quiet.messages], [[{ type: "text", text: "ttt: joined as Demo:O" }], [{ role: "user", content: [{ text: "hi" }] }]])
    // Mid-turn, normal mail waits for the turn-end wake; only urgent mail adds a line.
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "send", "Demo:O", "--", "to-o")).code, 0)
    assert.deepEqual((await opencode([{ role: "user", content: [{ text: "hi" }] }])).messages, [{ role: "user", content: [{ text: "hi" }] }])
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "send", "Demo:O", "--urgent", "--", "now")).code, 0)
    const user = await opencode([{ role: "user", content: [{ text: "hi" }] }])
    const tool = await opencode([{ role: "assistant", content: [{ text: "calling" }] }])
    assert.deepEqual([user.system, tool.system], [quiet.system, quiet.system], "the system prompt stays byte-identical")
    assert.match(user.messages[0]?.content[1]?.text ?? "", /^ttt: 2 unread for Demo:O\. Run: ttt read\n- thread /)
    assert.deepEqual(tool.messages.map((message) => [message.role, message.content.length]), [["assistant", 1], ["user", 1]], "never added to an assistant turn")
    const sent = await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "send", "A:A", "--", "to-a")
    assert.equal(sent.code, 0, sent.stderr)
    const before = receipts()

    // ACC-49: pane A without a chat ID gets one notice naming A; joined chat B (no mail) gets nothing;
    // unjoined chat U gets nothing, inside pane A too (the chat ID decides, DEC-144).
    const a = await hook(home, inPane, "claude", "")
    assert.deepEqual([a.code, a.stderr], [0, ""])
    assert.match(a.stdout, /^ttt: 1 unread for A:A\. Run: ttt read\n- thread ttt-\S+: 1 unread, first ttt-\S+\n$/)
    for (const [env, id, out] of [[outside, "b", ""], [outside, "u", ""], [inPane, "u", ""]] as const) {
      assert.deepEqual(await hook(home, env, "claude", json(id)).then((r) => [r.code, r.stdout, r.stderr]), [0, out, ""])
    }
    assert.deepEqual(receipts(), before, "receipt-neutral")
    // Antigravity: conversationId names the chat. An agy started from an OpenCode shell keeps its variable; agy wins.
    const agyEnv = { ...outside, ANTIGRAVITY_CONVERSATION_ID: "g", OPENCODE_SESSION_ID: "o", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1", ANTIGRAVITY_CSRF_TOKEN: "t1" }
    assert.equal((await tttEnv(home, agyEnv, "join", "Demo", "--name", "G")).code, 0)
    // The agy server route lives in a 0600 file, never in SQLite; any later command of a new agy process rewrites it.
    const route = join(home, "wake", "antigravity-g.route")
    assert.deepEqual([JSON.parse(await readFile(route, "utf8")), (await stat(route)).mode & 0o777], [{ address: "127.0.0.1:1", token: "t1" }, 0o600])
    assert.equal((await tttEnv(home, { ...agyEnv, ANTIGRAVITY_CSRF_TOKEN: "t2" }, "whoami")).code, 0)
    assert.equal(JSON.parse(await readFile(route, "utf8")).token, "t2")
    assert.ok(!readFileSync(join(home, "ttt.sqlite")).includes("t2\""), "no token in the store")
    const agy = async(hookEventName: string, conversationId = "g", lastUserInput = "hi") =>
      JSON.parse((await hook(home, outside, "antigravity", JSON.stringify({ conversationId, hookEventName, lastUserInput }))).stdout) as Record<string, unknown>
    const idle = join(home, "wake", "antigravity-g.idle")
    // Nothing new: Stop marks the chat idle for the daemon wake; the next model call clears the mark.
    assert.deepEqual(await agy("Stop"), {})
    assert.ok(existsSync(idle))
    assert.deepEqual(await agy("PreInvocation"), {})
    assert.ok(!existsSync(idle))
    // FYI mail never injects or continues; normal reply-needed mail stays out of the turn and Stop continues once.
    const toG = async(...args: string[]) => { assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "send", "Demo:G", ...args)).code, 0) }
    await toG("--no-reply", "--", "fyi-g")
    assert.deepEqual([await agy("PreInvocation"), await agy("Stop")], [{}, {}], "FYI alone stays silent")
    await toG("--", "to-g")
    assert.deepEqual(await agy("PreInvocation"), {}, "normal mail never mid-turn")
    assert.match(JSON.stringify(await agy("Stop")), /^\{"decision":"continue","reason":"ttt: 2 unread for Demo:G\./)
    assert.deepEqual(await agy("Stop"), {})
    // Urgent mail is injected once at any model call; injected steps stay in the chat, so no repeat.
    await toG("--urgent", "--", "now-g")
    const afterG = receipts()
    assert.match(JSON.stringify(await agy("PreInvocation")), /^\{"injectSteps":\[\{"systemMessage":\{"systemMessage":"ttt: 3 unread for Demo:G\. Run: ttt read\\n- thread /)
    assert.deepEqual(await agy("PreInvocation"), {})
    assert.deepEqual(receipts(), afterG, "receipt-neutral")
    // An unjoined chat and a subagent (empty lastUserInput) get nothing.
    assert.deepEqual(await agy("PreInvocation", "sub", ""), {})
    assert.deepEqual(await agy("PreInvocation", "new"), {})

    // ACC-50: malformed and empty input print nothing; a stopped daemon autostarts within the deadline.
    for (const input of ["{not json", ""]) assert.deepEqual(await hook(home, outside, "codex", input).then((r) => [r.code, r.stdout]), [0, ""])
    // ACC-50: Codex chat X, 300 unread threads, daemon stopped first.
    for (let n = 0; n < 300; n += 20) {
      const runs = await Promise.all(Array.from({ length: 20 }, (_, i) => tttEnv(home, inPane, "thread", "new", `t${n + i}`, "--with", "Demo:X", "--", "m")))
      for (const run of runs) assert.equal(run.code, 0, run.stderr)
    }
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    const many = await hook(home, outside, "codex", json("x"))
    assert.deepEqual([many.code, many.stderr], [0, ""])
    assert.ok(many.ms < 15_000 && Buffer.byteLength(many.stdout) <= 8000, `${many.ms} ms, ${Buffer.byteLength(many.stdout)} bytes`)
    assert.match(many.stdout, /^ttt: 300 unread for Demo:X\. Run: ttt read\n(- thread .*\n){50}- 250 more threads with unread mail remain\n$/)

    // Maintenance lock, then an incompatible store: no stdout, exit 0, one stderr line, within 15 s.
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    const release = acquireOwnership(home)
    const held = await hook(home, outside, "codex", json("x"))
    release()
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    db.exec("update store_meta set schema_version = 99")
    db.close()
    const newer = await hook(home, outside, "codex", json("x"))
    for (const run of [held, newer]) {
      assert.deepEqual([run.code, run.stdout, run.stderr.trim().split("\n").length], [0, "", 1], run.stderr)
      assert.ok(run.ms < 15_000, `${run.ms} ms`)
    }
  } finally {
    await dispose(home)
  }
}, 180_000)

test("ACC-64/70 Claude wake: the daemon writes the trigger, only the own hook's .fired accepts and it reads the mail, replace and remove clean up", async() => {
  const home = await tempHome()
  await writeFile(join(home, "config.json"), JSON.stringify({ tmux: { inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 } }))
  const { pane, inPane } = await shellPane("K")
  const wake = join(home, "wake")
  const trigger = join(wake, "k1")
  const fire = (session: string, file: string) => hook(home, outside, "claude --wake",
    JSON.stringify({ session_id: session, hook_event_name: "FileChanged", file_path: file, event: "change" })).then((r) => [r.code, r.stdout, r.stderr])
  const receipt = (): string => sql(home, "select state, notified_at is not null as notified from receipts")[0] ?? ""
  try {
    assert.equal((await tttEnv(home, inPane, "whoami")).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "k1" }, "join", "K", "--name", "K")).code, 0)
    const watch = await hook(home, outside, "claude --watch", JSON.stringify({ session_id: "k1", hook_event_name: "SessionStart" }))
    assert.deepEqual(JSON.parse(watch.stdout), { hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: [trigger] } })
    assert.deepEqual(await fire("k1", trigger), [0, "", ""], "no mail: no wake")

    // A stale .fired from an earlier wake never counts: the daemon deletes it before it writes the trigger.
    await mkdir(wake, { recursive: true })
    await writeFile(`${trigger}.fired`, "stale\n")
    assert.equal((await tttAs(home, "K:S", "send", "K:K", "--", "wake-body")).code, 0)
    for (const deadline = Date.now() + 10_000; !existsSync(trigger) && Date.now() < deadline;) await sleep(50)
    assert.deepEqual([existsSync(trigger), existsSync(`${trigger}.fired`), receipt()], [true, false, "unread 0"])
    assert.deepEqual(await fire("k2", join(wake, "k2")), [0, "", ""], "another chat's trigger")
    assert.deepEqual(await fire("k2", trigger), [0, "", ""], "another chat seeing this trigger")
    const [code, stdout, stderr] = await fire("k1", trigger)
    assert.deepEqual([code, stdout, existsSync(`${trigger}.fired`)], [2, "", true])
    assert.match(String(stderr), /wake-body/, "the mail in full, in the transcript")
    assert.equal(receipt(), "read 0", "the wake hook read it")
    assert.doesNotMatch((await exec("tmux", ["-L", SOCKET, "capture-pane", "-p", "-t", pane])).stdout, /ttt:/, "no paste")

    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "k2" }, "join", "K", "--name", "K", "--replace")).code, 0)
    assert.deepEqual([existsSync(trigger), existsSync(`${trigger}.fired`)], [false, false], "replace deletes the old chat's files")
    await writeFile(join(wake, "k2"), "x\n")
    assert.equal((await tttEnv(home, { HOME: home }, "setup", "claude", "--remove")).code, 0)
    assert.equal(existsSync(wake), false, "remove deletes the wake folder")
  } finally {
    await dispose(home)
  }
}, 120_000)

test("a pane border names its chat; an offline teammate rejoins, a left or replaced one stays outside with one lookup", async() => {
  const home = await tempHome()
  const { pane, inPane } = await shellPane("L")
  const border = async(): Promise<string> => (await exec("tmux", ["-L", SOCKET, "list-panes", "-t", pane, "-F", PANE_BORDER_FORMAT])).stdout.trim()
  const claude = { ...inPane, CLAUDE_CODE_SESSION_ID: "c1" }
  const start = (id: string, title: string) => hook(home, inPane, "claude --watch", JSON.stringify({ session_id: id, hook_event_name: "SessionStart", source: "resume", session_title: title }))
  const online = (): string[] => sql(home, "select t.name, b.descriptor from runtime_bindings b join teammates t on t.id = b.teammate_id where b.active = 1 and b.kind = 'claude'")
  const number = pane.slice(1)
  try {
    assert.equal(await border(), `${number} | -`, "nothing joined")
    assert.equal((await tttEnv(home, claude, "join", "L", "--name", "Lee")).code, 0)
    assert.equal(await border(), `${number} | claude | Lee`, "join labels the pane; Claude takes its title at the next prompt")
    const shown = (args: string[]): Promise<string> => exec("tmux", ["-L", SOCKET, "show-options", "-v", ...args]).then((r) => r.stdout.trim())
    assert.deepEqual([await shown(["-p", "-t", pane, "pane-border-format"]), await shown(["-w", "-t", pane, "pane-border-status"])],
      [PANE_BORDER_FORMAT, "top"], "a plain tmux session gets the border on that pane only")
    assert.equal((await hook(home, inPane, "claude --end", JSON.stringify({ session_id: "c1" }))).code, 0)
    assert.deepEqual([await border(), online()], [`${number} | -`, []], "end frees the label and the chat binding")
    assert.equal((await start("c1", "Lee-171226_1200-fix #labels")).code, 0)
    assert.deepEqual([await border(), online()], [`${number} | claude | Lee @ fix #labels`, ["Lee c1"]], "resume rejoins with the old name")
    await exec("tmux", ["-L", SOCKET, "set-option", "-p", "-t", pane, "@ttt_label_cmd", "other"])
    assert.equal(await border(), `${number} | -`, "another program in the pane hides the label")
    // Another chat took Lee meanwhile: the resumed chat stays unjoined and gets no label.
    assert.equal((await hook(home, inPane, "claude --end", JSON.stringify({ session_id: "c1" }))).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "c2" }, "join", "L", "--name", "Lee")).code, 0)
    assert.equal((await start("c1", "t")).code, 0)
    assert.deepEqual([await border(), online()], [`${number} | -`, ["Lee c2"]])
    // A prompt hook rejoins an offline teammate silently (agy fires no SessionStart on resume); a left one stays out.
    const agy = { ...outside, ANTIGRAVITY_CONVERSATION_ID: "g1" }
    const prompt = (id: string) => hook(home, outside, "antigravity", JSON.stringify({ conversationId: id, hookEventName: "PreInvocation", lastUserInput: "hi" }))
    const on = (id: string): string[] => sql(home, `select t.name from runtime_bindings b join teammates t on t.id = b.teammate_id where b.active = 1 and b.descriptor = '${id}'`)
    const status = async(): Promise<string> => (await tttEnv(home, outside, "teammate", "list", "--session", "L", "--offline")).stdout
    assert.equal((await tttEnv(home, agy, "join", "L", "--name", "Gee")).code, 0)
    // agy's chat end is the daemon's presence-lock check; here the binding ends by hand, with the daemon stopped.
    assert.equal((await tttEnv(home, outside, "daemon", "stop")).code, 0)
    const db = new DatabaseSync(join(home, "ttt.sqlite"))
    try { db.exec("update runtime_bindings set active = 0 where descriptor = 'g1'") } finally { db.close() }
    assert.match(await status(), /Gee +offline/, "a chat gone without leave is offline")
    assert.deepEqual([(await prompt("g1")).stdout, on("g1")], ["{}\n", ["Gee"]], "offline: rejoined silently, no text")
    assert.equal((await tttEnv(home, agy, "leave")).code, 0)
    assert.match(await status(), /Gee +left/)
    const marker = join(home, "wake", "outside-antigravity-g1")
    assert.deepEqual([(await prompt("g1")).stdout, on("g1"), existsSync(marker)], ["{}\n", [], true], "left: no rejoin; one lookup leaves the marker")
    assert.equal((await tttEnv(home, outside, "daemon", "stop")).code, 0)
    const quiet = await prompt("g1")
    assert.deepEqual([quiet.stdout, JSON.parse((await tttEnv(home, outside, "daemon", "status")).stdout).state], ["{}\n", "stopped"], "a marked chat never starts the daemon")
    assert.equal((await tttEnv(home, agy, "join", "L", "--name", "Gee")).code, 0)
    assert.equal(existsSync(marker), false, "join removes the marker")
    assert.match(await status(), /Gee +online/)
    // A replaced chat is outside ttt: c1 lost Lee to c2 above, so its prompt does one lookup and stays silent.
    assert.doesNotMatch((await hook(home, outside, "claude", JSON.stringify({ session_id: "c1" }))).stdout, /ttt:|additionalContext/)
    assert.equal(existsSync(join(home, "wake", "outside-claude-c1")), true)
  } finally {
    await dispose(home)
  }
}, 120_000)

test("ACC-65 the sender's next prompt notice and inbox say once that no wake reached a recipient", async() => {
  const home = await tempHome()
  await writeFile(join(home, "config.json"), JSON.stringify({ wake: { warnSeconds: 10 } }))
  const s = { ...outside, CODEX_THREAD_ID: "s1" }
  const t = { ...outside, CODEX_THREAD_ID: "t1" }
  try {
    // A's Codex route has no control socket, so it refuses; K's Claude hook never writes .fired.
    for (const [env, name] of [[s, "S"], [t, "T"], [{ ...outside, CODEX_THREAD_ID: "a1", CODEX_HOME: join(home, "none") }, "A"], [{ ...outside, CLAUDE_CODE_SESSION_ID: "k1" }, "K"]] as const) {
      assert.equal((await tttEnv(home, env, "join", "W", "--name", name)).code, 0)
    }
    const m1 = (await tttEnv(home, s, "send", "A", "K", "--", "m1")).stdout.match(/ttt-\S+|T\d{8}-[\d.]+/)?.[0]
    const m2 = (await tttEnv(home, t, "send", "A", "--", "m2")).stdout.match(/ttt-\S+|T\d{8}-[\d.]+/)?.[0]
    // A valid 8,000-character name: its notice header shortens the label, and mail plus warnings stay in budget.
    const l = { ...outside, CODEX_THREAD_ID: "l1", CODEX_HOME: join(home, "none") }
    const long = "L".repeat(8000)
    assert.equal((await tttEnv(home, l, "join", "W", "--name", long)).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "k1" }, "send", long, "--", "to-l")).code, 0)
    assert.equal((await tttEnv(home, l, "send", "A", "--", "from-l")).code, 0)
    await sleep(11_000)
    const messages = sql(home, "select count(*) from messages")
    const prompt = async(): Promise<string> => (await hook(home, outside, "codex", JSON.stringify({ session_id: "s1" }))).stdout
    const line = (name: string, id = m1): string => `ttt: could not wake ${name} for ${String(id)}; it waits for ${name}'s next prompt\n`
    assert.deepEqual([await prompt(), await prompt()], [line("A") + line("K"), ""])
    // A refused option consumes no warning: the next count still shows it.
    assert.equal((await tttEnv(home, t, "read", "--count", "--max", "1")).code, 2)
    const count = async(): Promise<string> => (await tttEnv(home, t, "read", "--count")).stderr
    assert.deepEqual([await count(), await count()], [line("A", m2), ""])
    assert.deepEqual([sql(home, "select count(*) from messages"), sql(home, "select state from receipts")], [messages, Array(5).fill("unread")])
    for (const wake of [true, false]) {
      await writeFile(join(home, "config.json"), JSON.stringify({ wake: { enabled: wake, warnSeconds: 10 } }))
      const { stdout, stderr } = await hook(home, outside, "codex", JSON.stringify({ session_id: "l1" }))
      assert.deepEqual([stderr, stdout.startsWith("ttt: 1 unread for W:LLL"), stdout.includes("could not wake A"), Buffer.byteLength(stdout) <= 8000], ["", true, wake, true])
    }
  } finally {
    await dispose(home)
  }
}, 120_000)

test("ACC-72: Antigravity hook clears dedup when mail is wait-covered or read and shows unread mail again after wait ends", async() => {
  const home = await tempHome()
  const agy = { ...outside, ANTIGRAVITY_CONVERSATION_ID: "g1" }
  const agyHook = async(hookEventName: "PreInvocation" | "Stop"): Promise<Record<string, unknown>> =>
    JSON.parse((await hook(home, outside, "antigravity", JSON.stringify({ conversationId: "g1", hookEventName, lastUserInput: "hi" }))).stdout) as Record<string, unknown>
  try {
    assert.equal((await tttEnv(home, { ...outside, CODEX_THREAD_ID: "s1" }, "join", "G", "--name", "S")).code, 0)
    assert.equal((await tttEnv(home, agy, "join", "G", "--name", "G")).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CODEX_THREAD_ID: "s1" }, "send", "G", "--urgent", "--", "hello")).code, 0)
    const m1 = sql(home, "select id from messages order by store_seq desc limit 1")[0] ?? ""
    assert.ok(m1.startsWith("ttt-"))
    assert.ok("injectSteps" in await agyHook("PreInvocation"), "first hook injects unread notice")
    assert.deepEqual(await agyHook("PreInvocation"), {}, "repeat hook dedups unchanged notice")
    // Live thread wait hides m1 without reading it and clears .last so ending the wait exposes m1 again.
    const ids = sql(home, "select session_id, id, name from teammates").map((row) => row.split(" "))
    const ref = (name: string) => { const [sessionId, teammateId] = ids.find((r) => r[2] === name)!; return { sessionId: sessionId!, teammateId: teammateId! } }
    const st = status(await ttt(home, "daemon", "status"))
    const waiter = connect(home)
    try {
      const store = { incarnation: st.application.incarnation!, configRevision: st.configRevision }
      const { subject: _, ...replyIn } = send(store, "checking").input
      waiter.send({ ...send(store, ""), op: "reply", callId: randomUUID(),
        input: { ...replyIn, actor: ref("G"), targets: [ref("S")], inReplyTo: m1, audience: "sender", wait: { waitId: randomUUID(), seconds: 30 } } })
      assert.equal((await waiter.next())["outcome"], "committed")
      assert.deepEqual([await agyHook("PreInvocation"), await agyHook("Stop")], [{}, {}], "wait-covered mail stays silent")
    } finally { waiter.end(); await sleep(150) }
    const afterWait = await agyHook("Stop")
    assert.equal(afterWait["decision"], "continue", "ending unread wait exposes the mail again")
    assert.equal((await tttEnv(home, agy, "read")).code, 0)
    assert.deepEqual([await agyHook("PreInvocation"), await agyHook("Stop")], [{}, {}], "consuming read leaves no mail text or Stop continuation")
    assert.equal(existsSync(join(home, "wake", "antigravity-g1.idle")), true, "Stop marks idle after consuming read")
  } finally {
    await dispose(home)
  }
}, 60_000)

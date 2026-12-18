// Real CLI from source against a private tmux server (`-L ttt-e2e-<pid>`), never the developer's session.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, beforeAll, test } from "vitest"

const exec = promisify(execFile)
const SOCKET = `ttt-e2e-${process.pid}`
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const panes: Record<string, string> = {}
let home = ""
let socketPath = ""
const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", SOCKET, ...args])).stdout.trim()
const call = async(as: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> =>
  exec(process.execPath, [BIN, ...args], { env: { ...process.env, TTT_HOME: home, TMUX: `${socketPath},0,0`, TMUX_PANE: panes[as] ?? "", ...env } })
const ttt = async(as: string, ...args: string[]): Promise<string> => (await call(as, args)).stdout.trim()
const sent = (out: string): string => /T\d{8}-\d+\.\d+/.exec(out)?.[0] ?? assert.fail(out)
const option = async(target: string, name: string): Promise<string> => tmux("display-message", "-p", "-t", target, `#{${name}}`)
async function until<T>(probe: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = await probe()
    if (ok(value)) return value
    if (Date.now() > deadline) assert.fail(`timed out; last: ${String(value)}`)
    await sleep(100)
  }
}
const shows = async(pane: string, needle: string): Promise<string> => until(async() => tmux("capture-pane", "-p", "-J", "-t", pane), (text) => text.includes(needle))

beforeAll(async() => {
  home = await mkdtemp(join(tmpdir(), "ttt-e2e-"))
  await writeFile(join(home, "config.jsonc"), `{ // fast timings, a deterministic harness that runs no shell
    "tmux": { "inputSettleMs": 50, "postPasteMs": 50, "enterPresses": 1, "postSendMs": 50 },
    "harnesses": { "echo": { "bin": "echo ready; exec dd of=/dev/null status=none", "ready": "^ready$", "default": true } }, }`)
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "-n", "A", "-x", "160", "-y", "40", "dd of=/dev/null status=none")
  await tmux("set-option", "-gw", "pane-base-index", "1")
  await tmux("new-window", "-t", "work", "-n", "B", "dd of=/dev/null status=none")
  socketPath = await tmux("display-message", "-p", "#{socket_path}")
  for (const name of ["A", "B"]) {
    panes[name] = await option(`work:${name}`, "pane_id")
    await ttt(name, "whoami")
  }
})
afterAll(async() => {
  await tmux("kill-server").catch(() => undefined)
  await rm(home, { recursive: true, force: true })
})

test("mail flow: one thread per pair, short IDs, headers, thread verbs, cancel and refusals", async() => {
  const id = sent(await ttt("A", "send", "B", "--", "hello from A"))
  const thread = id.slice(0, -2)
  assert.equal(await ttt("A", "send", "B", "--no-reply", "--", "second message"), `queued ${thread}.2 -> B`, "a plain send reuses the open pair thread")
  await shows(panes["B"]!, "ttt: 2 new from A(2)")
  assert.equal(await option("work:B", "@ttt_unread"), "2")
  const head = (n: number, tail = ""): string => `${thread} · A ${thread}\\.${n} · \\d\\d:\\d\\d \\(\\d+s ago\\)${tail}`
  assert.match(await ttt("B", "read"), new RegExp(`^${head(1, " · reply needed")}\\nhello from A\\n---\\n${head(2)}\\nsecond message\\nopen: ${thread} \\(A\\)$`))
  assert.equal(await option("work:B", "@ttt_unread"), "")
  assert.equal(await ttt("B", "read"), "ttt: no unread messages.", "an unchanged open: line is not repeated")
  assert.equal(await ttt("B", "thread", id, "reply", "--", "on it"), `queued ${thread}.3 -> A`)
  await assert.rejects(call("B", ["thread", thread, "reply", "--", "x"]), (error: { code: number; stderr: string }) => error.code === 2 && error.stderr.includes(`ttt thread ${thread}.M reply`))
  await assert.rejects(call("B", ["reply", id, "--", "x"]), (error: { code: number; stderr: string }) => error.code === 2 && error.stderr.includes("ttt thread THREAD.M reply"))
  for (const removed of [["ack", id], ["send", "B", "--replace", "k", "--", "x"]]) await assert.rejects(call("B", removed), (error: { code: number }) => error.code === 2)
  assert.match(await ttt("A", "thread", thread), new RegExp(`^${thread} · open · A, B · 3 messages\\n${thread}\\.1 A [^\\n]* · reply needed: hello from A\\n${thread}\\.2 A [^\\n]*: second message\\n`
    + `${thread} · B ${thread}\\.3 [^\\n]* · reply needed\\non it\\n {2}A: unread [^]*2 earlier messages as one line; all bodies: ttt thread ${thread} --full$`))
  const stored = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
  const oldId = (stored.prepare("select id from messages where thread_seq = 1 and thread_id = (select id from threads where ref = ?)").get(thread) as { id: string }).id
  stored.close()
  assert.match(await ttt("A", "thread", oldId, "--full"), /hello from A\n {2}B: read /, "a stored ttt-... ID still works")
  const body = "urgent-body: keep \"quotes\", $(cmd) and `ticks`\n\nline two"
  const urgent = sent(await ttt("A", "send", "B", "--urgent", "--no-reply", "--", body))
  await shows(panes["B"]!, "ttt: URGENT from A(1)")
  assert.match(await ttt("A", "thread", urgent), /^ {2}B: unread .* n /m)
  assert.ok((await ttt("B", "read", "--peek")).includes(body))
  assert.match(await ttt("B", "read", "--headers-only"), new RegExp(`^${thread} · A ${urgent.replace(".", "\\.")} [^\\n]*\\n {2}urgent-body[^]*ttt: headers only; 1 message still unread\\.$`))
  assert.ok((await ttt("B", "read")).includes(body))
  const retract = sent(await ttt("A", "send", "B", "--no-reply", "--", "please ignore"))
  assert.equal(await ttt("A", "cancel", retract), `cancelled ${retract} -> B`)
  assert.match(await ttt("B", "read"), /^ttt: no unread messages \(1 cancelled\)\.$/)
  assert.match(await ttt("A", "thread", retract), /^ {2}B: cancelled\b[^]*\bby A\b/m)
  // A named thread: its name rides every header and the open: line.
  const named = sent(await ttt("A", "thread", "new", "cache work", "--with", "B", "--", "plan"))
  assert.notEqual(named.slice(0, -2), thread)
  assert.match(await ttt("B", "read"), new RegExp(`^${named.slice(0, -2)} cache work · A ${named.replace(".", "\\.")} [^]*\\nplan\\nopen: ${named.slice(0, -2)} cache work \\(A\\), ${thread} \\(A\\)$`))
  await assert.rejects(ttt("A", "send", "A", "--", "me"), /refusing to send a message to yourself/)
  await assert.rejects(ttt("A", "send", "ZZZ", "--", "x"), /unknown target: ZZZ/)
  assert.match(await ttt("A", "tmux", "capture", "B", "--lines", "40", "--grep", "URGENT from A"), /URGENT from A/)
})

test("identity follows TMUX_PANE, never ancestry; a second pane is its own seat; a gui seat gets no paste", async() => {
  // A wrong TMUX_PANE is refused, not repaired from the process tree: the probe runs inside a pane of its own.
  const probe = await tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "work", "-n", "PROBE",
    `TTT_HOME=${home} TMUX_PANE=%99999 "${process.execPath}" "${BIN}" whoami 2>&1; exec dd of=/dev/null status=none`)
  await shows(probe, "ttt needs a registered tmux pane")
  await tmux("kill-pane", "-t", probe)
  const second = await tmux("split-window", "-t", "work:A", "-P", "-F", "#{pane_id}", "dd of=/dev/null status=none")
  // A refused send from the fresh pane never stamps it; only its first committed send does.
  panes["A-2"] = second
  await assert.rejects(ttt("A-2", "send", "ZZZ", "--", "x"), /unknown target: ZZZ/)
  assert.equal(await option(second, "@ttt_agent"), "", "a refused command never stamps the seat")
  await ttt("A-2", "send", "B", "--no-reply", "--", "pane probe")
  await until(async() => option(second, "@ttt_agent"), (name) => name === "A-2")
  assert.equal(await option(panes["A"]!, "@ttt_agent"), "A")
  assert.match(await ttt("B", "read"), /^T\d{8}-\d+ · A-2 T\d{8}-\d+\.1 · [^]*pane probe/)
  await ttt("B", "send", "A-2", "--", "second seat probe")
  await shows(second, "ttt: 1 new from B(1);")
  assert.equal(await ttt("A-2", "whoami"), `session: work\nname: A-2\nwindow: A\npane: ${second}`)
  const wide = await ttt("B", "send", "--all", "--no-reply", "--", "all hands")
  assert.match(wide, /-> A, A-2$/)
  // A window with no registered agent is not a target: no first-pane stand-in.
  await tmux("new-window", "-d", "-t", "work", "-n", "EMPTY", "dd of=/dev/null status=none")
  await assert.rejects(ttt("B", "send", "EMPTY", "--", "x"), /unknown target: EMPTY/)
  await assert.rejects(ttt("B", "tmux", "capture", "EMPTY"), /unknown target: work:EMPTY/)
  // Mail queued for an unbound (imported) teammate pastes once after `whoami` registers its pane.
  const db = new DatabaseSync(join(home, "ttt.sqlite"))
  db.exec(`insert into teammates (id,session_id,name,name_key,origin,created_at) select '${randomUUID()}', session_id, 'EMPTY', 'empty', 'imported', created_at from teammates where name='B'`)
  db.close()
  await ttt("B", "send", "EMPTY", "--", "queued before registration")
  panes["EMPTY"] = await option("work:EMPTY", "pane_id")
  assert.match(await ttt("EMPTY", "whoami"), /^name: EMPTY\n[^]*registered now as EMPTY/m)
  assert.equal((await shows(panes["EMPTY"], "ttt: 1 new from B(1)")).match(/ttt: 1 new from B/g)?.length, 1)
  await tmux("kill-window", "-t", "work:EMPTY")
  // The daemon settles an overdue unread receipt by itself; status names it before and after.
  const short = sent(await ttt("A", "send", "B", "--ttl", "1", "--no-reply", "--", "short-lived"))
  assert.match(await until(async() => ttt("A", "thread", short), (text) => /^ {2}B: superseded /m.test(text)), /^ {2}B: superseded .*expired$/m)
  await ttt("B", "read", "--gui")
  const gui = sent(await ttt("A", "send", "B", "--urgent", "--no-reply", "--", "gui now"))
  assert.match(await ttt("A", "thread", gui), /^ {2}B: unread {2}q /m)
  await tmux("set-option", "-p", "-t", panes["B"]!, "-u", "@ttt_gui")
  await ttt("B", "read")
  await ttt("B", "read")
})

test("a waiter gets its reply directly, never pasted; empty waits time out honestly", async() => {
  await ttt("A", "read")
  const asking = ttt("A", "send", "B", "--wait", "--timeout", "20", "--", "what is the answer?")
  await sleep(1_000)
  const question = sent(await ttt("B", "read"))
  assert.match(await ttt("B", "thread", question, "reply", "--", "forty-two"), /^queued T\d{8}-\d+\.\d+ -> A$/)
  assert.match(await asking, /forty-two/)
  assert.equal(await ttt("A", "read", "--wait", "--timeout", "1"), "ttt: nothing arrived within 1s; 0 unread.")
  await assert.rejects(ttt("A", "read", "--timeout", "5"), /--timeout needs --wait/)
})

test("tmux.enabled false refuses tmux work before any effect; joined chats join, send, read and get hook notices", async() => {
  const off = await mkdtemp(join(tmpdir(), "ttt-off-"))
  try {
    await writeFile(join(off, "config.jsonc"), "{\"tmux\": {\"enabled\": false}}")
    for (const args of [["send", "B", "--", "hello"], ["tmux", "tree"]]) {
      await assert.rejects(call("A", args, { TTT_HOME: off }), (error: { code?: number; stderr?: string }) =>
        error.code === 2 && /tmux is disabled by tmux\.enabled: false/.test(error.stderr ?? ""))
    }
    // DEC-170: the daemon owns config.jsonc; refused commands leave no sessions, teammates or messages.
    assert.equal((await call("A", ["teammate", "list", "--all", "--offline", "--json"], { TTT_HOME: off, PATH: "", TMUX: "", TMUX_PANE: "" })).stdout.trim(), "[]")
    // TASK-49: joined chats need no tmux at all (disabled and no binary on PATH): join, send, read, hook.
    const chat = (id: string): NodeJS.ProcessEnv => ({ TTT_HOME: off, PATH: "", TMUX: "", TMUX_PANE: "", CODEX_THREAD_ID: id })
    for (const [id, name] of [["c1", "A"], ["c2", "B"]] as const) await call("A", ["join", "Off", "--name", name], chat(id))
    await call("A", ["send", "B", "--no-reply", "--", "no tmux"], chat("c1"))
    const hook = async(id: string): Promise<{ stdout: string }> => {
      const run = exec(process.execPath, [BIN, "hook", "codex"], { env: { ...process.env, ...chat(id) } })
      run.child.stdin?.end(JSON.stringify({ session_id: id }))
      return run
    }
    assert.match((await hook("c2")).stdout, /^ttt: 1 unread for Off:B\. Run: ttt read\n/)
    assert.match((await call("A", ["read"], chat("c2"))).stdout, /no tmux/)
    assert.equal((await hook("c3")).stdout, "", "a chat outside ttt sees no ttt text")
    await assert.rejects(call("A", ["read"], chat("c3")), (error: { code?: number; stderr?: string }) => error.code === 2 && /run ttt join/.test(error.stderr ?? ""))
    await call("A", ["daemon", "stop"], chat("c1"))
  } finally { await rm(off, { recursive: true, force: true }) }
})

test("restore from a hostile install path normalizes session and hook windows; create, drive, save and restore", async() => {
  const root = await mkdtemp(join(tmpdir(), "tm-"))
  const isolated = await mkdtemp(join(tmpdir(), "ttt-e2e-layout-"))
  await writeFile(join(isolated, "config.jsonc"), await readFile(join(home, "config.jsonc"), "utf8"))
  const odd = join(root, "sp ' \"$HOME\" $(touch INJECTED) `touch TICK` ; # #{session_name}")
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: isolated, TMUX_TMPDIR: root }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  const outside = async(...args: string[]): Promise<string> => (await exec(process.execPath, [BIN, ...args], { env })).stdout.trim()
  const server = async(...args: string[]): Promise<string> => (await exec("tmux", args, { env, cwd: root })).stdout.trim()
  try {
    await mkdir(odd)
    await copyFile(process.execPath, join(odd, "node")) // a symlink would resolve back to the ordinary path
    await symlink(BIN, join(odd, "ttt.mjs"))
    await server("-f", "/dev/null", "new-session", "-d", "-s", "anchor", "dd of=/dev/null status=none")
    await writeFile(join(root, "base.jsonc"), "{ \"version\": 1, \"windows\": [{ \"name\": \"MAIN\", \"panes\": [{ \"command\": \"dd of=/dev/null status=none\" }] }] }")
    await outside("tmux", "layout", "import", join(root, "base.jsonc"))
    const created = await exec(join(odd, "node"), [join(odd, "ttt.mjs"), "tmux", "restore", "base", "--name", "team", "--cwd", root], { env, cwd: root })
    assert.match(created.stdout, /^ttt: session team set up with profile agents: .*hook after-new-window installed\.$/m)
    assert.equal(await server("show-options", "-v", "-t", "team", "@ttt_setup"), "agents")
    assert.doesNotMatch(await server("show-options", "-g"), /@ttt_/)
    const scratch = await server("new-window", "-t", "team", "-P", "-F", "#{window_id}", "dd of=/dev/null status=none")
    await until(async() => server("display-message", "-p", "-t", scratch, "#{window_name}"), (name) => name === "W-1")
    assert.equal(await server("show-options", "-wA", "-v", "-t", scratch, "remain-on-exit"), "on")
    assert.equal((await readdir(root)).some((name) => /^(INJECTED|TICK)$/.test(name)), false, "path text never ran as shell")
    assert.match(await outside("tmux", "doctor", "--session", "team"), /^ok {3}setup: profile agents/m)
    assert.match(await outside("tmux", "create", "--session", "team", "--window", "CODER", "--harness", "echo"), /^created CODER @\d+ pane %\d+ \(echo, ready after/)
    await outside("tmux", "type", "--session", "team", "CODER", "--", "typed-ok")
    await outside("tmux", "press", "--session", "team", "CODER", "Enter")
    assert.equal(await outside("tmux", "wait", "--session", "team", "CODER", "--for", "^typed-ok$", "--timeout", "5"), "typed-ok")
    assert.match(await outside("tmux", "save", "--session", "team", "team-copy"), /^saved \d+ windows to layout team-copy \(revision 1\)$/m)
    assert.match(await outside("tmux", "restore", "team-copy", "--name", "team2"), /^layout team-copy: \d+ windows created\.$/m)
    assert.match(await outside("tmux", "tree", "--session", "team2"), /CODER/)
  } finally {
    await exec(join(odd, "node"), [join(odd, "ttt.mjs"), "daemon", "stop"], { env }).catch(() => undefined)
    await server("kill-server").catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    await rm(isolated, { recursive: true, force: true })
  }
})

const childEnv = (): NodeJS.ProcessEnv => ({ ...process.env, TTT_HOME: home, TMUX: `${socketPath},0,0`, TMUX_PANE: panes["A"]! })

async function pendingEnvelope(op: string, linked: boolean | null = null): Promise<string | null> {
  try {
    const entries = await readdir(join(home, "recovery"), { recursive: true })
    for (const entry of entries) {
      if (typeof entry !== "string" || !entry.endsWith(".json")) continue
      const parsed = JSON.parse(await readFile(join(home, "recovery", entry), "utf8")) as { requestId?: string; op?: string; input?: { waitId?: string } }
      if (parsed.op !== op || parsed.requestId === undefined) continue
      if (linked !== null && Object.hasOwn(parsed.input ?? {}, "waitId") !== linked) continue
      return parsed.requestId
    }
    return null
  } catch { return null }
}

test("a killed waiter leaves a recoverable envelope; show reads the retained result and retry does not resend", async() => {
  const child = spawn(process.execPath, [BIN, "send", "B", "--wait", "--timeout", "20", "--", "killed wait"], { env: childEnv() })
  const id = await until(async() => pendingEnvelope("send"), Boolean)
  await until(async() => ttt("A", "recover", "show", id!), (shown) => /"kind":"retained"|"outcome":"observed"/.test(shown)) // daemon has it before the kill
  child.kill("SIGKILL")
  await once(child, "exit")
  assert.match(await ttt("A", "recover", "show", id!), /"kind":"retained"|"outcome":"observed"/)
  assert.equal((await call("A", ["recover", "retry", id!])).stderr, "", "a replayed send prints nothing on stderr")
  const batch = await ttt("B", "read")
  assert.equal((batch.match(/^killed wait$/gm) ?? []).length, 1)
})

test("losing the daemon mid-wait exits 3 with the saved request id", async() => {
  const child = spawn(process.execPath, [BIN, "read", "--wait", "--timeout", "20"], { env: childEnv(), stdio: ["ignore", "ignore", "pipe"] })
  const stderr: Buffer[] = []
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
  const id = await until(async() => pendingEnvelope("wait"), Boolean)
  const pids = (await exec("pgrep", ["-f", home])).stdout.trim().split("\n").filter((pid) => pid !== "")
  for (const pid of pids) process.kill(Number(pid), "SIGKILL")
  const [code] = await once(child, "exit")
  assert.equal(code, 3)
  const error = Buffer.concat(stderr).toString()
  // The daemon can die during an identity query between linked requests, not only during a write.
  assert.match(error, /outcome unknown.*ttt recover show|daemon query outcome unknown/)
  assert.equal(await pendingEnvelope("wait"), id, "the opening request stays recoverable")
})

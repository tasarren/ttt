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
const sent = (out: string): string => /ttt-\d{8}-\d{6}-[0-9a-f]+/.exec(out)?.[0] ?? assert.fail(out)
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
  await writeFile(join(home, "config.jsonc"), `{ "notifySeconds": 1, // fast timings, a deterministic harness that runs no shell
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

test("mail flow: batched notice, badge, read, ack, reply, urgent, cancel and refusals", async() => {
  const id = sent(await ttt("A", "send", "B", "--", "hello from A"))
  assert.match(await ttt("A", "send", "B", "--no-reply", "--", "second message"), /^queued ttt-/)
  await shows(panes["B"]!, "ttt: 2 new from A(2); 2 unread. Run: ttt read")
  assert.equal(await option("work:B", "@ttt_unread"), "2")
  assert.match(await ttt("B", "read"), /^ttt: 2 messages[^]*hello from A[^]*second message[^]*0 unread messages remain\.\nopen: ttt-\S+ \(A, second message\), ttt-\S+ \(A, hello from A\)$/)
  assert.equal(await option("work:B", "@ttt_unread"), "")
  assert.match(await ttt("B", "reply", id, "--", "on it"), new RegExp(`-> A \\(thread ${id}\\)$`))
  assert.match(await ttt("A", "thread", id), /\(2 messages\)[^]*\]: hello from A\n\n[^]*on it\n {2}A: unread [^]*1 earlier message shown as headers; full history: ttt thread \S+ --full$/)
  assert.deepEqual(await call("B", ["ack", id, "--", "handled"]), { stdout: `acked ${id}\n`, stderr: "" }, "answered: plain ack")
  assert.deepEqual(await call("B", ["ack", id, "--", "again"]), { stdout: `already acked ${id}\n`, stderr: "" }, "a repeated ack changes nothing")
  assert.match(await ttt("A", "thread", id, "--full"), /^ {2}B: acked .*note "handled"/m)
  const body = "urgent-body: keep \"quotes\", $(cmd) and `ticks`\n\nline two"
  const urgent = sent(await ttt("A", "send", "B", "--urgent", "--no-reply", "--", body))
  assert.doesNotMatch(await shows(panes["B"]!, `ttt: URGENT from A(1) [${urgent}]. Run: ttt read`), /urgent-body/)
  assert.match(await ttt("A", "thread", urgent), /^ {2}B: unread .* n /m)
  assert.ok((await ttt("B", "read", "--peek")).includes(body))
  assert.match(await ttt("B", "read", "--headers-only"), /\(headers; still unread\)[^]*\(no-reply\)/)
  assert.ok((await ttt("B", "read")).includes(body))
  const owed = sent(await ttt("A", "send", "B", "--", "answer me"))
  await assert.rejects(call("B", ["ack", owed]), (error: { code: number; stderr: string }) => error.code === 1 && error.stderr.includes(`${owed} from A expects a reply; ack does not answer it. Use: ttt reply ${owed}`))
  assert.match(await ttt("A", "thread", owed), /^ {2}B: unread /m, "refused ack leaves the receipt")
  const noted = await call("B", ["ack", owed, "--", "my answer"])
  assert.match(noted.stdout, new RegExp(`^queued ttt-\\S+ -> A \\(thread ${owed}\\)\\nacked ${owed}\\n$`))
  assert.match(noted.stderr, new RegExp(`${owed} expected a reply; your note was sent as a reply\\. Next time use: ttt reply ${owed}`))
  assert.match(await ttt("A", "thread", owed), /\(2 messages\)[^]*my answer/)
  const unsure = sent(await ttt("A", "send", "B", "--", "answer, then lose the ack"))
  const lose = { NODE_OPTIONS: `--import ${new URL("./fixtures/lose-response.mjs", import.meta.url).href}` }
  const lost = await call("B", ["ack", unsure, "--", "sent once"], lose).then(() => assert.fail("lost ack must exit 3"), (error: unknown) => error as { code: number; stderr: string })
  assert.equal(lost.code, 3)
  assert.match(lost.stderr, new RegExp(`note was sent as the reply to ${unsure}; the ack outcome is unknown: .*ttt recover show`))
  const request = /request (\S+) outcome unknown/.exec(lost.stderr)?.[1] ?? assert.fail(lost.stderr)
  await ttt("B", "recover", "retry", request)
  assert.match(await ttt("A", "thread", unsure, "--full"), /^ {2}B: acked .*note "sent once"/m)
  assert.match(await ttt("A", "thread", unsure), /\(2 messages\)/, "recovery sends no second reply")
  const before = await ttt("A", "read", "--count")
  await assert.rejects(call("B", ["ack", "ttt-20260101-000000-0000dead", "--", "lost"]), /UNKNOWN_MESSAGE|unknown message/i, "a failed check stops before any reply")
  const dropped = sent(await ttt("A", "send", "B", "--", "dropped ask"))
  await ttt("A", "cancel", dropped)
  await assert.rejects(call("B", ["ack", dropped, "--", "late"]), "a terminal receipt gets no reply")
  await assert.rejects(call("A", ["ack", dropped, "--", "mine"]), "a non-recipient gets no reply")
  assert.match(await ttt("A", "thread", dropped), /\(1 message\)/)
  assert.equal(await ttt("A", "read", "--count"), before)
  const fyi = sent(await ttt("A", "send", "B", "--no-reply", "--", "fyi"))
  const ask = sent(await ttt("A", "send", "B", "--", "ask"))
  await assert.rejects(call("B", ["ack", "--all"]), (error: { code: number; stdout: string; stderr: string }) => error.code === 1
    && error.stdout.endsWith(`acked ${urgent}\nacked ${fyi}\n`) && error.stderr.includes(`skipped ${ask}: it expects a reply. Use: ttt reply ${ask}`))
  await ttt("B", "reply", ask, "--", "done")
  assert.equal(await ttt("B", "ack", "--all"), `acked ${ask}`, "ack --all after the reply")
  // --replace supersedes only the older unread receipt with that key (ACC-13).
  const older = sent(await ttt("A", "send", "B", "--no-reply", "--replace", "k", "--", "old status"))
  const newer = sent(await ttt("A", "send", "B", "--no-reply", "--replace", "k", "--", "new status"))
  assert.match(await ttt("A", "thread", older), new RegExp(`^ {2}B: superseded .*superseded by ${newer}`, "m"))
  await ttt("B", "ack", newer)
  const retract = sent(await ttt("A", "send", "B", "--no-reply", "--", "please ignore"))
  assert.equal(await ttt("A", "cancel", retract), `cancelled ${retract} -> B`)
  assert.match(await ttt("B", "read"), /^ttt: no unread messages \(2 cancelled\)\.\nopen: (ttt-\S+ \(A, [^)]+\), ){5}\+6 more$/)
  assert.match(await ttt("A", "thread", retract), /^ {2}B: cancelled\b[^]*\bby A\b/m)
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
  assert.match(await ttt("B", "read"), /\[1\/1\] A-2 ttt-[^]*pane probe/)
  await ttt("B", "send", "A-2", "--no-reply", "--", "second seat probe")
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
  await ttt("B", "send", "EMPTY", "--no-reply", "--", "queued before registration")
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
  // ACC-74: hint only through the exact active pane binding (an unbound pane stamped A gets none); a lost lookup still sends.
  const owed = sent(await ttt("A", "send", "B", "--no-reply", "--", "open work"))
  panes["SPOOF"] = await tmux("split-window", "-t", "work:B", "-P", "-F", "#{pane_id}", "dd of=/dev/null status=none")
  await tmux("set-option", "-p", "-t", panes["SPOOF"], "@ttt_agent", "A")
  const lose = { NODE_OPTIONS: `--import ${new URL("./fixtures/lose-response.mjs", import.meta.url).href}`, TTT_TEST_LOSE_OP: "overlap" }
  const runs = [await call("A", ["send", "B", "--", "same"]), await call("SPOOF", ["send", "B", "--", "spoof"]), await call("A", ["send", "B", "--", "lost"], lose)]
  assert.deepEqual(runs.map((run) => [/^queued ttt-/.test(run.stdout), run.stderr.includes(`open thread ${owed}`), run.stderr === ""]), [[true, true, false], [true, false, true], [true, false, true]])
  await tmux("kill-pane", "-t", panes["SPOOF"])
  await ttt("B", "read")
})

test("a waiter gets its reply directly, never pasted; empty waits time out honestly", async() => {
  await ttt("A", "read")
  const asking = ttt("A", "send", "B", "--wait", "--timeout", "20", "--", "what is the answer?")
  await sleep(1_000)
  const question = sent(await ttt("B", "read"))
  assert.match(await ttt("B", "reply", question, "--", "forty-two"), /-> A \(thread ttt-/)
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
  assert.equal((await call("A", ["recover", "retry", id!])).stderr, "", "a replayed send prints no overlap hint")
  const batch = await ttt("B", "read")
  assert.equal((batch.match(/^killed wait$/gm) ?? []).length, 1)
})

test("losing the daemon mid-wait exits 3 with the saved request id", async() => {
  const child = spawn(process.execPath, [BIN, "read", "--wait", "--timeout", "20"], { env: childEnv(), stdio: ["ignore", "ignore", "pipe"] })
  const stderr: Buffer[] = []
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
  await until(async() => pendingEnvelope("wait"), Boolean)
  const pids = (await exec("pgrep", ["-f", home])).stdout.trim().split("\n").filter((pid) => pid !== "")
  for (const pid of pids) process.kill(Number(pid), "SIGKILL")
  const [code] = await once(child, "exit")
  assert.equal(code, 3)
  assert.match(Buffer.concat(stderr).toString(), /outcome unknown.*ttt recover show/)
})

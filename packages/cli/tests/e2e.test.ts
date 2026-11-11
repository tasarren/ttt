// Real CLI from source against a private tmux server (`-L ttt-e2e-<pid>`), never the developer's session.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
  await writeFile(join(home, "config.jsonc"), `{ "notifySeconds": 1, // fast timings, deterministic shell harness
    "tmux": { "inputSettleMs": 50, "postPasteMs": 50, "enterPresses": 1, "postSendMs": 50 },
    "harnesses": { "shell": { "bin": "sh", "ready": "^[^ ]*[$#] *$", "default": true } }, }`)
  await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "-n", "A", "-x", "160", "-y", "40", "sh")
  await tmux("set-option", "-gw", "pane-base-index", "1")
  await tmux("new-window", "-t", "work", "-n", "B", "sh")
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
  assert.match(await ttt("A", "B", "--", "second, via shorthand"), /^queued ttt-/)
  await shows(panes["B"]!, "ttt: 2 new from A(2); 2 unread. Run: ttt read")
  assert.equal(await option("work:B", "@ttt_unread"), "2")
  assert.match(await ttt("B", "read"), /^ttt: 2 messages[^]*hello from A[^]*second, via shorthand[^]*0 unread messages remain\.$/)
  assert.equal(await option("work:B", "@ttt_unread"), "")
  assert.equal(await ttt("B", "ack", id, "--", "handled"), `acked ${id}`)
  assert.match(await ttt("A", "status", id), /^B: acked .*note "handled"/m)
  assert.match(await ttt("B", "reply", id, "--", "on it"), new RegExp(`-> A \\(thread ${id}\\)$`))
  assert.match(await ttt("A", "thread", id), /\(2 messages\)[^]*on it/)
  const body = "urgent-body: keep \"quotes\", $(cmd) and `ticks`\n\nline two"
  const urgent = sent(await ttt("A", "send", "B", "--urgent", "--no-reply", "--", body))
  assert.doesNotMatch(await shows(panes["B"]!, `ttt: URGENT from A(1) [${urgent}]. Run: ttt read`), /urgent-body/)
  assert.match(await ttt("A", "status", urgent), /^B: unread .* n /m)
  assert.ok((await ttt("B", "read", "--peek")).includes(body))
  assert.match(await ttt("B", "read", "--headers-only"), /\(headers; still unread\)[^]*\(no-reply\)/)
  assert.ok((await ttt("B", "read")).includes(body))
  const owed = sent(await ttt("A", "send", "B", "--", "answer me"))
  assert.match((await call("B", ["ack", owed, "--", "my answer"])).stderr, new RegExp(`${owed} from A expects a reply; an ACK note is not sent`))
  const retract = sent(await ttt("A", "send", "B", "--no-reply", "--", "please ignore"))
  assert.equal(await ttt("A", "cancel", retract), `cancelled ${retract} -> B`)
  assert.equal(await ttt("B", "read"), "ttt: no unread messages (1 cancelled).")
  assert.match(await ttt("A", "status", retract), /^B: cancelled\b[^]*\bby A\b/m)
  await assert.rejects(ttt("A", "send", "A", "--", "me"), /refusing to send a message to yourself/)
  await assert.rejects(ttt("A", "send", "ZZZ", "--", "x"), /unknown target: ZZZ/)
  assert.match(await ttt("A", "tmux", "capture", "B", "--lines", "40", "--grep", "URGENT from A"), /URGENT from A/)
})

test("identity follows PID ancestry; a second pane is its own seat; a gui seat gets no paste", async() => {
  await tmux("send-keys", "-t", panes["B"]!, `TTT_HOME=${home} TMUX_PANE=%99999 "${process.execPath}" "${BIN}" whoami`, "Enter")
  assert.match(await shows(panes["B"]!, "via: pid-walk"), /^name: B *$/m)
  const second = await tmux("split-window", "-t", "work:A", "-P", "-F", "#{pane_id}", "sh")
  await tmux("send-keys", "-t", second, `TTT_HOME=${home} "${process.execPath}" "${BIN}" send B --no-reply -- pane probe`, "Enter")
  await until(async() => option(second, "@ttt_agent"), (name) => name === "A-1")
  assert.equal(await option(panes["A"]!, "@ttt_agent"), "A")
  assert.match(await ttt("B", "read"), /\[1\/1\] A-1 ttt-[^]*pane probe/)
  panes["A-1"] = second
  await ttt("B", "send", "A-1", "--no-reply", "--", "second seat probe")
  await shows(second, "ttt: 1 new from B(1);")
  assert.match(await ttt("A-1", "whoami"), /^window: A \(its main agent is A; you are a second agent there\)$/m)
  const wide = await ttt("B", "broadcast", "--all", "--no-reply", "--", "all hands")
  assert.match(wide, /-> A$/)
  assert.doesNotMatch(wide, /A-1/)
  await ttt("B", "read", "--gui")
  const gui = sent(await ttt("A", "send", "B", "--urgent", "--no-reply", "--", "gui now"))
  assert.match(await ttt("A", "status", gui), /^B: unread {2}q /m)
  await tmux("set-option", "-p", "-t", panes["B"]!, "-u", "@ttt_gui")
  await ttt("B", "read")
})

test("migrate --dry-run reports without writing", async() => {
  const empty = await mkdtemp(join(tmpdir(), "ttt-migrate-"))
  try {
    await mkdir(join(empty, "boards"))
    const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: empty }
    delete env["TMUX"]
    delete env["TMUX_PANE"]
    const out = await exec(process.execPath, [BIN, "migrate", "--dry-run"], { env })
    assert.match(out.stdout, /^ttt: dry-run: 0 session\(s\), 0 teammate\(s\) would import; no changes\.$/m)
    assert.deepEqual(await readdir(empty), ["boards"])
  } finally { await rm(empty, { recursive: true, force: true }) }
})

test("retired root aliases and commands exit 2 with their replacement", async() => {
  for (const [name, replacement] of [["create", /ttt tmux create/], ["capture", /ttt tmux capture/], ["windows", /ttt tmux windows/],
    ["panes", /ttt tmux panes/], ["prune", /history is retained/], ["web", /ttt web was removed/], ["_notify", /daemon delivers notices/]] as const) {
    await assert.rejects(call("A", [name]), (error: { code?: number; stderr?: string }) =>
      error.code === 2 && replacement.test(error.stderr ?? ""))
  }
})

test("a waiter gets its reply directly, never pasted; empty waits time out honestly", async() => {
  await ttt("A", "ack", "--all")
  const asking = ttt("A", "send", "B", "--wait", "--timeout", "20", "--", "what is the answer?")
  await sleep(1_000)
  const question = sent(await ttt("B", "read"))
  assert.match(await ttt("B", "reply", question, "--", "forty-two"), /-> A \(thread ttt-/)
  assert.match(await asking, /forty-two/)
  assert.equal(await ttt("A", "read", "--wait", "--timeout", "1"), "ttt: nothing arrived within 1s; 0 unread.")
  await assert.rejects(ttt("A", "read", "--timeout", "5"), /--timeout needs --wait/)
})

test("tmux.enabled false refuses tmux work before any effect", async() => {
  const off = await mkdtemp(join(tmpdir(), "ttt-off-"))
  try {
    await writeFile(join(off, "config.jsonc"), "{\"tmux\": {\"enabled\": false}}")
    for (const args of [["send", "B", "--", "hello"], ["tmux", "windows"]]) {
      await assert.rejects(call("A", args, { TTT_HOME: off }), (error: { code?: number; stderr?: string }) =>
        error.code === 2 && /tmux is disabled by tmux\.enabled: false/.test(error.stderr ?? ""))
    }
    assert.deepEqual(await readdir(off), ["config.jsonc"])
  } finally { await rm(off, { recursive: true, force: true }) }
})

test("setup from a hostile install path normalizes session and hook windows; create, drive, save and restore", async() => {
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
    await server("-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sh")
    const created = await exec(join(odd, "node"), [join(odd, "ttt.mjs"), "tmux", "setup", "--name", "team", "--cwd", root, "--non-interactive"], { env, cwd: root })
    assert.match(created.stdout, /^ttt: session team set up with profile agents: .*hook after-new-window installed\.$/m)
    assert.equal(await server("show-options", "-v", "-t", "team", "@ttt_setup"), "agents")
    assert.doesNotMatch(await server("show-options", "-g"), /@ttt_/)
    const scratch = await server("new-window", "-t", "team", "-P", "-F", "#{window_id}", "sh")
    await until(async() => server("display-message", "-p", "-t", scratch, "#{window_name}"), (name) => name === "W-1")
    assert.equal(await server("show-options", "-wA", "-v", "-t", scratch, "remain-on-exit"), "on")
    assert.equal((await readdir(root)).some((name) => /^(INJECTED|TICK)$/.test(name)), false, "path text never ran as shell")
    assert.match(await outside("--session", "team", "tmux", "doctor"), /^ok {3}setup: profile agents/m)
    assert.match(await outside("--session", "team", "tmux", "create", "--window", "CODER", "--harness", "shell"), /^created CODER @\d+ pane %\d+ \(shell, ready after/)
    await outside("--session", "team", "tmux", "type", "CODER", "--", "echo typed-ok")
    await outside("--session", "team", "tmux", "press", "CODER", "Enter")
    assert.equal(await outside("--session", "team", "tmux", "wait", "CODER", "--for", "^typed-ok[ \\t]*$", "--timeout", "5"), "typed-ok")
    assert.match(await outside("--session", "team", "tmux", "save", "team-copy"), /^saved \d+ windows to layout team-copy \(revision 1\)$/m)
    assert.match(await outside("tmux", "restore", "team-copy", "--as", "team2"), /^layout team-copy: \d+ windows created\.$/m)
    assert.match(await outside("--session", "team2", "tmux", "tree"), /CODER/)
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
  child.kill("SIGKILL")
  await once(child, "exit")
  const shown = await ttt("A", "recover", "show", id!)
  assert.match(shown, /"kind":"retained"|"outcome":"observed"/)
  await ttt("A", "recover", "retry", id!)
  const batch = await ttt("B", "read")
  assert.equal((batch.match(/killed wait/g) ?? []).length, 1)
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

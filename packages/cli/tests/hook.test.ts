import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { acquireOwnership } from "../src/daemon/ownership.ts"
import { dispose, tempHome, ttt, tttEnv } from "./fixtures/daemon.ts"
import type { Run } from "./fixtures/daemon.ts"

const exec = promisify(execFile)
const SOCKET = `ttt-hook-${process.pid}`
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
afterAll(async() => { await exec("tmux", ["-L", SOCKET, "kill-server"]).catch(() => undefined) })

/** `ttt hook HARNESS` with hook JSON on stdin, as Claude and Codex run it. */
async function hook(home: string, env: NodeJS.ProcessEnv, harness: string, stdin: string): Promise<Run & { ms: number }> {
  const started = performance.now()
  const child = execFile(process.execPath, [BIN, "hook", harness], { env: { ...process.env, TTT_HOME: home, ...env }, timeout: 30_000 })
  child.stdin!.end(stdin)
  const run = await new Promise<Run>((done) => {
    let stdout = ""
    let stderr = ""
    child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
    child.on("close", (code) => { done({ code: code ?? -1, stdout, stderr }) })
  })
  return { ...run, ms: performance.now() - started }
}

test("ACC-49/50 ttt hook prints one bounded notice for the resolved caller only, and never fails the prompt", async() => {
  const home = await tempHome()
  await exec("tmux", ["-L", SOCKET, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "sh"])
  const pane = (await exec("tmux", ["-L", SOCKET, "display-message", "-p", "-t", "A:A", "#{pane_id}"])).stdout.trim()
  const path = (await exec("tmux", ["-L", SOCKET, "display-message", "-p", "#{socket_path}"])).stdout.trim()
  const outside: NodeJS.ProcessEnv = { TMUX: "", TMUX_PANE: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", OPENCODE_SESSION_ID: "" }
  const inPane = { ...outside, TMUX: `${path},0,0`, TMUX_PANE: pane }
  const json = (id: string): string => JSON.stringify({ session_id: id, prompt: "hi" })
  const receipts = (): unknown => {
    const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
    try { return db.prepare("select message_id, recipient_id, state, read_at from receipts order by message_id").all() } finally { db.close() }
  }
  try {
    // An empty home holds no caller: a chat gets the join reminder, no store is created and no daemon starts.
    const remind = "ttt: this claude chat has not joined a teammate. Run: ttt join [SESSION] --name NAME\n"
    assert.deepEqual(await hook(home, outside, "claude", json("b")).then((r) => [r.code, r.stdout, r.stderr]), [0, remind, ""])
    assert.equal((await tttEnv(home, inPane, "whoami")).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "join", "Demo", "--name", "B")).code, 0)
    assert.equal((await tttEnv(home, { ...outside, CODEX_THREAD_ID: "x" }, "join", "Demo", "--name", "X")).code, 0)
    const sent = await tttEnv(home, { ...outside, CLAUDE_CODE_SESSION_ID: "b" }, "send", "A:A", "--", "to-a")
    assert.equal(sent.code, 0, sent.stderr)
    const before = receipts()

    // ACC-49: pane A without a chat ID gets one notice naming A; joined chat B (no mail) gets nothing;
    // unjoined chat U gets the reminder, inside pane A too (the chat ID decides, DEC-144).
    const a = await hook(home, inPane, "claude", "")
    assert.deepEqual([a.code, a.stderr], [0, ""])
    assert.match(a.stdout, /^ttt: 1 unread for A:A\. Run: ttt read\n- thread ttt-\S+: 1 unread, first ttt-\S+\n$/)
    for (const [env, id, out] of [[outside, "b", ""], [outside, "u", remind], [inPane, "u", remind]] as const) {
      assert.deepEqual(await hook(home, env, "claude", json(id)).then((r) => [r.code, r.stdout, r.stderr]), [0, out, ""])
    }
    assert.deepEqual(receipts(), before, "receipt-neutral")

    // ACC-50: malformed and empty input print nothing; a stopped daemon autostarts within the deadline.
    for (const input of ["{not json", ""]) assert.deepEqual(await hook(home, outside, "codex", input).then((r) => [r.code, r.stdout]), [0, ""])
    // ACC-50: Codex chat X, 300 unread threads, daemon stopped first.
    for (let n = 0; n < 300; n += 20) {
      const runs = await Promise.all(Array.from({ length: 20 }, (_, i) => tttEnv(home, inPane, "send", "Demo:X", "--subject", `t${n + i}`, "--", "m")))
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

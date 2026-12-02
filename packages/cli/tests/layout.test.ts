import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { serializeSessionRecord } from "../src/session-record.ts"
import type { SessionRecord } from "../src/session-record.ts"

const execFileAsync = promisify(execFile)

const FIX = `
{
  // a hand edit survives import
  "version": 1,
  "session": "A",
  "cwd": "~/work",
  "profile": "agents",
  "windows": [
    { "name": "A", "panes": [{ "command": null, "agent": true }] },
    { "name": "B", "layout": "aaaa,80x24,0,0{40x24,0,0,0,39x24,41,0,1}", "panes": [{ "command": "sh" }, { "title": "logs" }] },
  ],
}
`
const TWO_CELL = "aaaa,80x24,0,0{40x24,0,0,0,39x24,41,0,1}"
const RECORD: SessionRecord = { version: 1, session: "A", profile: "agents", hookBin: "/bin/ttt", layout: "A", createdAt: "2026-11-10T12:00:00.000Z" }

const roots: string[] = []
afterAll(async() => { for (const root of roots) await rm(root, { recursive: true, force: true }) })
async function scratch(): Promise<string> {
  const base = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, "ttt-layout-lib-"))
  roots.push(root)
  return root
}

const BIN = new URL("../src/ttt.ts", import.meta.url).pathname

test("layout and record import/export refuse stale revisions and preserve bytes; a missing layout or legacy home refuses before any effect", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const home = await mkdtemp(join(tmpdir(), "ttt-layout-cmd-"))
  const tmuxDir = await mkdtemp(join(tmpdir(), "ttt-layout-tmux-"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home, TMUX_TMPDIR: tmuxDir }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  const run = async(...args: string[]): Promise<string> => (await execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root })).stdout
  const fails = async(code: number, ...args: string[]): Promise<string> => {
    let stderr = ""
    await assert.rejects(execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root }), (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, code, args.join(" "))
      stderr = error.stderr ?? ""
      return true
    })
    return stderr
  }
  try {
    const source = join(root, "A.jsonc")
    await writeFile(source, FIX, "utf8")
    assert.match(await run("tmux", "layout", "import", source), /imported layout A revision 1/)
    const out = join(root, "out.jsonc")
    await run("tmux", "layout", "export", "A", out)
    assert.equal(await readFile(out, "utf8"), FIX, "export writes the exact stored bytes")
    await writeFile(out, "keep me", "utf8")
    await fails(2, "tmux", "layout", "export", "A", out)
    assert.equal(await readFile(out, "utf8"), "keep me", "a refused export never deletes the destination")
    await run("tmux", "layout", "export", "A", out, "--force")
    assert.equal(await readFile(out, "utf8"), FIX)
    await fails(1, "tmux", "layout", "import", source)
    assert.match(await run("tmux", "layout", "import", source, "--force"), /imported layout A revision 2/)
    await fails(2, "tmux", "layout", "export", "missing", join(root, "x.jsonc"))

    const recordSource = join(root, "session.json")
    await writeFile(recordSource, serializeSessionRecord(RECORD), "utf8")
    assert.match(await run("tmux", "record", "import", recordSource), /imported session record A revision 1/)
    await fails(1, "tmux", "record", "import", recordSource)
    const recordOut = join(root, "record-out.json")
    await run("tmux", "record", "export", "A", recordOut)
    assert.equal(await readFile(recordOut, "utf8"), serializeSessionRecord(RECORD))
    assert.match(await run("tmux", "layout", "import", source, "--force"), /imported layout A revision 3/)
    assert.match(await fails(2, "tmux", "restore", "missing", "--name", "ghost"), /no layout named missing \(run: ttt tmux layout list\)/)
    assert.equal(await execFileAsync("tmux", ["has-session", "-t", "ghost"], { env }).then(() => true, () => false), false, "a refused restore never creates the session")
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env })
    await rm(join(home, "ttt.sqlite"))
    await mkdir(join(home, "boards", "demo"), { recursive: true })
    assert.match(await fails(4, "tmux", "layout", "import", source), /run ttt migrate first \(MIGRATION_REQUIRED\)/, "a legacy JSON home refuses stored layouts")
  } finally {
    await execFileAsync("tmux", ["kill-server"], { env }).catch(() => undefined)
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(tmuxDir, { recursive: true, force: true })
  }
})

test("a mid-build tmux fault reports created windows and the real cleanup", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const home = await mkdtemp(join(tmpdir(), "ttt-layout-fault-"))
  const socket = `ttt-layout-fault-${process.pid}`
  const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home }
  const tmux = async(...args: string[]): Promise<string> => (await execFileAsync("tmux", ["-L", socket, ...args], { env: tmuxEnv })).stdout.trim()
  const socketPath = await tmux("-f", "/dev/null", "new-session", "-d", "-s", "keep", "dd of=/dev/null status=none").then(() => tmux("display-message", "-p", "#{socket_path}"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home, TMUX: `${socketPath},0,0` }
  delete env["TMUX_PANE"]
  const run = async(...args: string[]): Promise<string> => (await execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root })).stdout
  try {
    const source = join(root, "D.jsonc")
    await writeFile(source, JSON.stringify({ version: 1, session: "D", windows: [
      { name: "A", panes: [{ command: "dd of=/dev/null status=none" }] },
      { name: "B", layout: TWO_CELL, panes: [{ command: "dd of=/dev/null status=none" }, { command: "dd of=/dev/null status=none" }] },
    ] }), "utf8")
    await run("tmux", "layout", "import", source)
    // A real tmux fault after both windows exist: the wrapper fails only select-layout.
    const real = (await execFileAsync("which", ["tmux"])).stdout.trim()
    const bin = join(root, "bin")
    await mkdir(bin, { recursive: true })
    const wrapper = join(bin, "tmux")
    await writeFile(wrapper, `#!/bin/sh\nfor arg do\n  if [ "$arg" = "select-layout" ]; then echo "injected select-layout failure" >&2; exit 1; fi\ndone\nexec ${JSON.stringify(real)} "$@"\n`, "utf8")
    await chmod(wrapper, 0o755)
    await assert.rejects(execFileAsync(process.execPath, [BIN, "tmux", "restore", "D", "--name", "doomed"], { env: { ...env, PATH: `${bin}:${process.env["PATH"] ?? ""}` }, cwd: root }),
      (error: { stderr?: string }) => /created before the fault: A, B[^]*session removed[^]*injected select-layout failure/.test(error.stderr ?? ""))
    await assert.rejects(tmux("has-session", "-t", "doomed"))
    assert.equal(await tmux("has-session", "-t", "keep").then(() => "alive"), "alive", "an unrelated session is never touched")
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

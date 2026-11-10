import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname

/** Shell prompts arrive after the pane exists; wait for two equal non-empty captures. */
async function settledCapture(capture: () => Promise<string>): Promise<string> {
  let previous = ""
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await capture()
    if (current !== "" && current === previous) return current
    previous = current
    await sleep(20)
  }
  return previous
}

test("tmux.enabled false refuses tmux operations before effects, help still works", async() => {
  const root = await mkdtemp(join(tmpdir(), "ttt-off-"))
  try {
    await writeFile(join(root, "config.jsonc"), "{\"tmux\": {\"enabled\": false}}")
    const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: root }
    delete env["TMUX"]
    delete env["TMUX_PANE"]
    assert.match((await exec(process.execPath, [BIN, "tmux", "--help"], { env, cwd: root })).stdout, /ttt tmux/)
    for (const args of [["tmux", "setup", "--name", "off", "--non-interactive"], ["create", "--name", "X"]]) {
      await assert.rejects(exec(process.execPath, [BIN, ...args], { env, cwd: root }), (error: { code?: number; stderr?: string }) => {
        assert.equal(error.code, 2)
        assert.match(error.stderr ?? "", /tmux is disabled by tmux\.enabled: false/)
        return true
      })
    }
    assert.deepEqual(await readdir(root), ["config.jsonc"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("tmux.enabled false inside a live pane stamps, pastes and stores nothing", async() => {
  const root = await mkdtemp(join(tmpdir(), "ttt-off-live-"))
  const socket = `ttt-off-${process.pid}`
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args], { cwd: root })).stdout.trim()
  try {
    await writeFile(join(root, "config.jsonc"), "{\"tmux\": {\"enabled\": false}}")
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "off", "-n", "A", "sh")
    const b = await tmux("new-window", "-t", "off", "-n", "B", "-P", "-F", "#{pane_id}", "sh")
    const a = await tmux("display-message", "-p", "-t", "off:A", "#{pane_id}")
    const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: root, TMUX: `${await tmux("display-message", "-p", "#{socket_path}")},0,0`, TMUX_PANE: a }
    const before = await settledCapture(() => tmux("capture-pane", "-p", "-t", b))
    for (const args of [["send", "B", "--", "hello"], ["read"], ["windows"], ["capture", "B"]]) {
      await assert.rejects(exec(process.execPath, [BIN, ...args], { env, cwd: root }), (error: { code?: number; stderr?: string }) => {
        assert.equal(error.code, 2, args.join(" "))
        assert.match(error.stderr ?? "", /tmux is disabled by tmux\.enabled: false/)
        return true
      })
    }
    for (const pane of [a, b]) assert.equal(await tmux("show-options", "-pqv", "-t", pane, "@ttt_agent"), "")
    assert.equal(await tmux("capture-pane", "-p", "-t", b), before)
    assert.deepEqual(await readdir(root), ["config.jsonc"])
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("setup hook treats executable paths as literal shell arguments and tmux formats", async() => {
  const root = await mkdtemp(join(tmpdir(), "ttt-hook-"))
  const socket = `ttt-hook-${process.pid}`
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args], { cwd: root })).stdout.trim()
  try {
    const odd = join(root, "space ' \"$HOME\" $(touch INJECTED) `touch BACKTICK` ; # #{session_name}")
    await mkdir(odd)
    const node = join(odd, "node")
    const bin = join(odd, "ttt.mjs")
    await copyFile(process.execPath, node) // A symlink would resolve process.execPath back to the ordinary path.
    await symlink(BIN, bin)
    await writeFile(join(root, "config.jsonc"), "{}")
    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "anchor", "sh")
    const socketPath = await tmux("display-message", "-p", "#{socket_path}")
    const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: root, TMUX: `${socketPath},0,0` }
    delete env["TMUX_PANE"]
    await exec(node, [bin, "tmux", "setup", "--name", "quoted", "--cwd", root, "--non-interactive"], { env, cwd: root })
    const window = await tmux("new-window", "-t", "quoted", "-P", "-F", "#{window_id}", "sh")
    assert.equal(await tmux("display-message", "-p", "-t", window, "#{window_name}"), "W-1")
    assert.equal(await tmux("show-options", "-wA", "-v", "-t", window, "remain-on-exit"), "on")
    assert.equal(await tmux("show-options", "-wA", "-v", "-t", window, "allow-rename"), "off")
    assert.deepEqual((await readdir(root)).sort(), ["sessions", "config.jsonc", odd.slice(root.length + 1)].sort(), "path text never ran as shell syntax")
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

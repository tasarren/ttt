import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

const exec = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const LIMIT = { timeout: 60_000 }

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ttt-config-"))
  t.after(async() => { await rm(root, { recursive: true, force: true }) })
  return root
}

function invoke(home: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> {
  return exec(process.execPath, [BIN, "config", ...args], { timeout: 5000, maxBuffer: 1024 * 1024,
    env: { ...process.env, TTT_HOME: home, PATH: "", TMUX: "", TMUX_PANE: "" } })
}

test("config defaults and validation create nothing in a missing home", LIMIT, async(t) => {
  const parent = await fixture(t)
  const home = join(parent, "missing")
  const shown = JSON.parse((await invoke(home, "show")).stdout) as { home: string; readMax: number; tmux: { enabled: boolean } }
  assert.equal(shown.home, home)
  assert.equal(shown.readMax, 10)
  assert.equal(shown.tmux.enabled, true)
  assert.equal((await invoke(home, "validate")).stdout, "Configuration valid.\n")
  assert.deepEqual(await readdir(parent), [])
})

test("config show preserves selected file and exposes regex settings without inherited process hints", LIMIT, async(t) => {
  const home = await fixture(t)
  const text = "// original bytes\n{\"readMax\": 4, \"tmux\": {\"enabled\": false}, \"harnesses\": {\"shell\": {\"bin\": \"sh\", \"ready\": \"^ready$\", \"default\": true}},}\n"
  await writeFile(join(home, "config.jsonc"), text)
  await writeFile(join(home, "config.json"), "{\"readMax\": 7}")
  const output = await invoke(home, "show")
  const shown = JSON.parse(output.stdout) as { readMax: number; harnesses: { declared: { shell: { ready: { source: string; flags: string } } } } }
  assert.equal(output.stderr, "")
  assert.equal(shown.readMax, 4)
  assert.equal(shown.harnesses.declared.shell.ready.source, "^ready$")
  for (const field of ["path", "currentPane", "lock", "boardRoot"]) assert.equal(Object.hasOwn(shown, field), false)
  await invoke(home, "validate")
  assert.equal(await readFile(join(home, "config.jsonc"), "utf8"), text)
  assert.equal(await readFile(join(home, "config.json"), "utf8"), "{\"readMax\": 7}")
  assert.deepEqual((await readdir(home)).sort(), ["config.json", "config.jsonc"])
})

test("config help bypasses malformed input; show and validate fail without fallback or rewriting", LIMIT, async(t) => {
  const home = await fixture(t)
  await writeFile(join(home, "config.jsonc"), "{ malformed")
  await writeFile(join(home, "config.json"), "{}")
  for (const args of [[], ["--help"], ["help"], ["show", "--help"], ["validate", "-h"]]) {
    assert.match((await invoke(home, ...args)).stdout, /usage: ttt config show\|validate/)
  }
  for (const command of ["show", "validate"]) {
    await assert.rejects(invoke(home, command), (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, 2)
      assert.match(error.stderr ?? "", /config\.jsonc: .* at offset/)
      return true
    })
  }
  assert.equal(await readFile(join(home, "config.jsonc"), "utf8"), "{ malformed")
  assert.deepEqual((await readdir(home)).sort(), ["config.json", "config.jsonc"])
})

test("config usage rejects unknown options and literal help after terminator without runtime setup", LIMIT, async(t) => {
  const home = await fixture(t)
  for (const args of [["write"], ["show", "--force"], ["validate", "extra"], ["show", "--", "--help"], ["--help", "extra"]]) {
    await assert.rejects(invoke(home, ...args), (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, 2)
      assert.match(error.stderr ?? "", /usage: ttt config|accepts no positional|Unknown option/)
      return true
    })
  }
  assert.deepEqual(await readdir(home), [])
})

test("config diagnostics never contact an already reachable daemon socket", LIMIT, async(t) => {
  const home = await fixture(t)
  await mkdir(join(home, "run"))
  let connected = 0
  const server = createServer((socket) => { connected++; socket.destroy() })
  await new Promise<void>((resolve) => { server.listen(join(home, "run", "ttt.sock"), resolve) })
  try {
    await invoke(home, "show")
    await invoke(home, "validate")
    assert.equal(connected, 0)
    assert.deepEqual(await readdir(home), ["run"])
    assert.deepEqual(await readdir(join(home, "run")), ["ttt.sock"])
  } finally { await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) }
})

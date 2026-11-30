import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { copyLegacySettings, daemonSettings, resolveSettings } from "../src/settings.ts"

const exec = promisify(execFile)
const BIN = new URL("../src/ttt.ts", import.meta.url).pathname
const homes: string[] = []
afterAll(async() => { for (const dir of homes) await rm(dir, { recursive: true, force: true }) })
async function home(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ttt-home-"))
  homes.push(dir)
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
  return dir
}
async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const name of (await readdir(dir)).sort()) files[name] = await readFile(join(dir, name), "utf8")
  return files
}
const config = async(dir: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> =>
  exec(process.execPath, [BIN, "config", ...args], { env: { ...process.env, TTT_HOME: dir, PATH: "", TMUX: "", TMUX_PANE: "" } })
const exit2 = (pattern: RegExp) => (error: { code?: number; exitCode?: number; message: string; stderr?: string }): boolean =>
  (error.code ?? error.exitCode) === 2 && pattern.test(error.stderr ?? error.message)

test("config precedence, validation and semantic revision; diagnostics never write", async() => {
  const empty = await home()
  const defaults = await resolveSettings({ TTT_HOME: empty })
  assert.deepEqual([defaults.home, defaults.readMax, defaults.notifySeconds, defaults.chats], [empty, 10, 20, []])
  assert.equal((await resolveSettings({ TTT_HOME: await home({ "config.json": "{\"readMax\": 3}", "settings.jsonc": "{\"readMax\": 5}" }) })).readMax, 3)
  const both = await home({ "config.jsonc": "// mine\n{\"readMax\": 4, \"tmux\": {\"enabled\": false},}\n", "config.json": "{\"readMax\": 3}" })
  const before = await snapshot(both)
  assert.equal((await resolveSettings({ TTT_HOME: both })).readMax, 4)
  const shown = JSON.parse((await config(both, "show")).stdout) as Record<string, unknown>
  assert.equal(shown["readMax"], 4)
  for (const field of ["path", "currentPane", "boardRoot"]) assert.equal(Object.hasOwn(shown, field), false)
  assert.equal((await config(both, "validate")).stdout, "Configuration valid.\n")
  await daemonSettings({ TTT_HOME: both })
  assert.deepEqual(await snapshot(both), before)
  const malformed = await home({ "config.jsonc": "{ oops ", "config.json": "{}" })
  await assert.rejects(resolveSettings({ TTT_HOME: malformed }), /config\.jsonc: .* at offset/)
  await assert.rejects(config(malformed, "validate"), exit2(/config\.jsonc: .* at offset/))
  assert.match((await config(malformed, "--help")).stdout, /usage: ttt config show\|validate/)
  await assert.rejects(config(malformed, "show", "--", "--help"), exit2(/usage: ttt config|accepts no positional/))
  const parent = await home()
  await config(join(parent, "missing"), "show")
  assert.deepEqual(await readdir(parent), [], "diagnostics create no home")
  for (const [text, pattern] of [["{\"notifySeconds\": -1}", /notifySeconds must be/], ["{\"tmux\": {\"enterPreses\": 1}}", /unknown setting "tmux\.enterPreses"/],
    ["{\"readMax\": 1001}", /readMax must be an integer from 0 to 1000/], ["{\"tmux\": {\"badges\": \"yes\"}}", /tmux\.badges must be true or false/],
    ["{\"wake\": {\"warnSeconds\": 9}}", /wake\.warnSeconds must be an integer from 10 to 86400/], ["{\"wake\": {\"enabled\": 1}}", /wake\.enabled must be true or false/]] as const) {
    await assert.rejects(resolveSettings({ TTT_HOME: await home({ "config.jsonc": text }) }), exit2(pattern))
  }
  const revision = async(files: Record<string, string>, env: NodeJS.ProcessEnv = {}): Promise<string> => (await daemonSettings({ ...env, TTT_HOME: await home(files) })).configRevision
  const base = await revision({})
  assert.equal(await revision({}, { PATH: "/elsewhere", TMUX_PANE: "%9" }), base)
  assert.equal(await revision({ "config.json": "{\"notifySeconds\": 20}" }), base, "explicit defaults are not a change")
  assert.notEqual(await revision({ "config.jsonc": "{\"notifySeconds\": 9}" }), base)
  assert.notEqual(await revision({ "config.jsonc": "{\"wake\": {\"enabled\": false}}" }), base, "REQ-40 wake is daemon configuration")
})

test("legacy settings copy publishes supported values once and never replaces config", async() => {
  const legacy = { readMax: 4, notifySeconds: 9, boardRoot: "/elsewhere", lock: { timeoutMs: 1 }, wait: { seconds: -1 },
    tmux: { postPasteMs: 1, enterPresses: 100_000_000_000_000, bogus: 1 } }
  const dir = await home({ "settings.jsonc": `{ /* old */\n${JSON.stringify(legacy).slice(1)}` })
  const before = await snapshot(dir)
  const copy = await copyLegacySettings(dir)
  assert.equal(copy.published, join(dir, "config.jsonc"))
  assert.deepEqual(copy.copied, ["notifySeconds", "readMax", "tmux.postPasteMs", "tmux.enterPresses"])
  assert.deepEqual(copy.skipped.map(({ key }) => key).sort(), ["boardRoot", "lock", "tmux.bogus", "wait.seconds"])
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.deepEqual([settings.readMax, settings.notifySeconds, settings.tmux.enterPresses], [4, 9, 100_000_000_000_000])
  const published = await readFile(join(dir, "config.jsonc"), "utf8")
  const again = await copyLegacySettings(dir)
  assert.equal(again.published, null)
  assert.match(again.skipped[0]?.reason ?? "", /config\.jsonc already exists/)
  assert.deepEqual(await snapshot(dir), { ...before, "config.jsonc": published })
  const blocked = await home({ "config.json": "{}", "settings.json": "{\"readMax\":3}" })
  assert.equal((await copyLegacySettings(blocked)).published, null)
  assert.deepEqual(await snapshot(blocked), { "config.json": "{}", "settings.json": "{\"readMax\":3}" })
  const overflow = await home({ "settings.json": JSON.stringify({ tmux: { postPasteMs: 500, enterPresses: 9007199254740991 } }) })
  assert.match((await copyLegacySettings(overflow)).skipped[0]?.reason ?? "", /coupled pacing group not copied/)
  assert.deepEqual(await readdir(overflow), ["settings.json"])
})

test("a running daemon reports its retained config revision until restart", { timeout: 120_000 }, async() => {
  const dir = await home({ "config.jsonc": "{}" })
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: dir, PATH: "", TMUX: "", TMUX_PANE: "" }
  const run = async(...args: string[]): Promise<{ stdout: string; stderr: string }> => exec(process.execPath, [BIN, ...args], { env })
  const reported = async(): Promise<string> => (JSON.parse((await run("daemon", "status")).stdout) as { configRevision: string }).configRevision
  try {
    await run("daemon", "start")
    const before = await reported()
    assert.equal(before, (await daemonSettings({ TTT_HOME: dir })).configRevision)
    await writeFile(join(dir, "config.jsonc"), "{\"notifySeconds\": 21}", "utf8")
    assert.equal((await resolveSettings({ TTT_HOME: dir })).notifySeconds, 21)
    const changed = (await daemonSettings({ ...process.env, TTT_HOME: dir })).configRevision
    assert.notEqual(changed, before)
    assert.equal(await reported(), before, "the running daemon keeps its validated snapshot")
    await run("daemon", "restart")
    assert.equal(await reported(), changed, "restart adopts the edited config")
  } finally {
    await run("daemon", "stop").catch(() => undefined)
  }
})

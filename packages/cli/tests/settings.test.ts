import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { daemonSettings, defaultSettings, resolveSettings } from "../src/settings.ts"

const homes: string[] = []
after(async() => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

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

test("no config file yields the defaults rooted at TTT_HOME", async() => {
  const dir = await home()
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.deepEqual(settings, defaultSettings(dir))
  assert.equal(settings.boardRoot, join(dir, "boards"))
  assert.equal(settings.notifySeconds, 20)
  assert.equal(settings.tmux.enabled, true)
})

test("config.jsonc accepts comments, trailing commas and partial overrides", async() => {
  const dir = await home({
    "config.jsonc": `{
      // batching window
      "notifySeconds": 5,
      "notifyOverrides": { "WATCHER": 10 },
      "tmux": { "enterPresses": 1, "badges": false, "enabled": false, },
    }`,
  })
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.equal(settings.notifySeconds, 5)
  assert.deepEqual(settings.notifyOverrides, { WATCHER: 10 })
  assert.equal(settings.tmux.enterPresses, 1)
  assert.equal(settings.tmux.postPasteMs, 500, "untouched keys keep their defaults")
  assert.equal(settings.tmux.badges, false)
  assert.equal(settings.tmux.enabled, false)
})

test("config precedence: jsonc wins, json is the fallback, malformed jsonc never falls through", async() => {
  assert.equal((await resolveSettings({ TTT_HOME: await home({ "config.json": "{\"readMax\": 3}" }) })).readMax, 3)
  const both = await home({ "config.jsonc": "{\"readMax\": 4}", "config.json": "{\"readMax\": 3}" })
  assert.equal((await resolveSettings({ TTT_HOME: both })).readMax, 4)
  const malformed = await home({ "config.jsonc": "{ oops ", "config.json": "{\"readMax\": 3}" })
  await assert.rejects(resolveSettings({ TTT_HOME: malformed }), /config\.jsonc: .* at offset/)
})

test("old settings files are migration input only, never runtime config", async() => {
  const dir = await home({ "settings.jsonc": "{\"readMax\": 3}", "settings.json": "{ oops " })
  assert.deepEqual(await resolveSettings({ TTT_HOME: dir }), defaultSettings(dir))
})

test("resolving and revision hashing leave config bytes unchanged", async() => {
  const dir = await home({ "config.jsonc": "// mine\n{\"readMax\": 4,}\n", "config.json": "{\"readMax\": 3}" })
  const before = await snapshot(dir)
  await resolveSettings({ TTT_HOME: dir })
  await daemonSettings({ TTT_HOME: dir })
  assert.deepEqual(await snapshot(dir), before)
})

test("config revision is semantic and excludes home, PATH and pane", async() => {
  const revision = async(files: Record<string, string>, env: NodeJS.ProcessEnv = {}): Promise<string> =>
    (await daemonSettings({ ...env, TTT_HOME: await home(files) })).configRevision
  const base = await revision({})
  assert.match(base, /^[0-9a-f]{64}$/)
  assert.equal(await revision({}, { PATH: "/elsewhere", TMUX_PANE: "%9" }), base, "home, PATH and pane are not config")
  assert.equal(await revision({ "config.jsonc": "// same values\n{\"notifySeconds\": 20, \"tmux\": {\"enabled\": true},}" }), base, "explicit defaults are not a change")
  assert.equal(await revision({ "config.json": "{\"notifySeconds\": 20}" }), base, "file name is not a change")
  for (const changed of ["{\"notifySeconds\": 9}", "{\"tmux\": {\"enabled\": false}}", "{\"harnesses\": {\"shell\": {\"bin\": \"sh\", \"ready\": \"^\\\\$ $\", \"default\": true}}}"]) {
    assert.notEqual(await revision({ "config.jsonc": changed }), base, changed)
  }
  const ready = (pattern: string): string => JSON.stringify({ harnesses: { shell: { bin: "sh", ready: pattern, default: true } } })
  assert.notEqual(await revision({ "config.jsonc": ready("^\\$ $") }), await revision({ "config.jsonc": ready("^# $") }), "regex source is config")
})

test("wait.maxIdle defaults to 5 and parses like its sibling keys", async() => {
  const bare = await home()
  assert.equal((await resolveSettings({ TTT_HOME: bare })).wait.maxIdle, 5)
  const tuned = await home({ "config.jsonc": "{\"wait\": {\"seconds\": 2, \"maxSeconds\": 4, \"maxIdle\": 2}}" })
  assert.deepEqual((await resolveSettings({ TTT_HOME: tuned })).wait, { seconds: 2, maxSeconds: 4, maxIdle: 2 })
})

test("bad values, unknown and removed keys, and syntax errors are exit-2 errors naming the file", async() => {
  const bad = async(text: string, pattern: RegExp): Promise<void> => {
    const dir = await home({ "config.jsonc": text })
    await assert.rejects(resolveSettings({ TTT_HOME: dir }), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { exitCode?: number }).exitCode, 2)
      assert.match(error.message, /config\.jsonc/)
      assert.match(error.message, pattern)
      return true
    })
  }
  await bad("{\"notifySeconds\": -1}", /notifySeconds must be/)
  await bad("{\"notifySeconds\": \"60\"}", /notifySeconds must be/)
  await bad("{\"notifyOverrides\": {\"../x\": 5}}", /notifyOverrides window name/)
  await bad("{\"notifyOverrides\": {\"B\": -1}}", /notifyOverrides\.B must be/)
  await bad("{\"notifyOverrides\": 5}", /notifyOverrides must be an object/)
  await bad("{\"notifySeconds\": 9007199254740992}", /notifySeconds must be an integer from 0 to 2147483/)
  await bad("{\"notifySeconds\": 2147484}", /notifySeconds must be an integer from 0 to 2147483/)
  await bad("{\"notifyOverrides\": {\"B\": 9007199254740992}}", /notifyOverrides\.B must be an integer from 0 to 2147483/)
  await bad("{\"tmux\": {\"postSendMs\": 2147483648}}", /tmux\.postSendMs must be an integer from 0 to 2147483647/)
  await bad("{\"tmux\": {\"enterPresses\": 9007199254740992}}", /tmux\.enterPresses must be an integer from 0 to 9007199254740991/)
  await bad("{\"tmux\": {\"enterPresses\": 9007199254740991}}", /tmux pacing inputSettleMs \+ postPasteMs \* enterPresses \+ postSendMs must be at most 9007199254738991 ms/)
  await bad("{\"readMax\": 1001}", /readMax must be an integer from 0 to 1000/)
  await bad("{\"readMax\": 0}", /readMax must be an integer of at least 1/)
  await bad("{\"capture\": {\"lines\": 0}}", /capture\.lines must be an integer of at least 1/)
  await bad("{\"wait\": {\"maxIdle\": 0}}", /wait\.maxIdle must be an integer of at least 1/)
  await bad("{\"capture\": {\"maxLines\": 0}}", /capture\.maxLines must be an integer of at least 1/)
  await bad("{\"tmux\": {\"enterPreses\": 1}}", /unknown setting "tmux\.enterPreses"/)
  await bad("{\"typo\": 1}", /unknown setting "typo"/)
  await bad("{\"tmux\": {\"badges\": \"yes\"}}", /tmux\.badges must be true or false/)
  await bad("{\"tmux\": {\"enabled\": 0}}", /tmux\.enabled must be true or false/)
  await bad("{\"boardRoot\": \"~/b\"}", /unknown setting "boardRoot"/)
  await bad("{\"lock\": {\"timeoutMs\": 5}}", /unknown setting "lock"/)
  await bad("{ oops ", /at offset/)
  const edge = await home({ "config.jsonc": "{\"notifySeconds\": 2147483, \"readMax\": 1000, \"tmux\": {\"postSendMs\": 2147483647}}" })
  const settings = await resolveSettings({ TTT_HOME: edge })
  assert.equal(settings.readMax, 1000)
  // Defaults 800 + 300 ms plus the 2 s margin leave exactly MAX_SAFE_INTEGER total.
  const pacing = await home({ "config.jsonc": "{\"tmux\": {\"postPasteMs\": 1, \"enterPresses\": 9007199254737891}}" })
  assert.equal((await resolveSettings({ TTT_HOME: pacing })).tmux.enterPresses, 9007199254737891)
  assert.match((await daemonSettings({ TTT_HOME: edge })).configRevision, /^[0-9a-f]{64}$/)
})

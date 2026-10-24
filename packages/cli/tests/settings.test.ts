import assert from "node:assert/strict"
import { promises as fsp } from "node:fs"
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { copyLegacySettings, daemonSettings, defaultSettings, resolveSettings } from "../src/settings.ts"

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

test("legacy settings copy publishes only supported values, once, and never replaces config", async() => {
  const legacy = {
    readMax: 4, notifySeconds: 9, notifyOverrides: { Review: 2 }, boardRoot: "/elsewhere",
    lock: { timeoutMs: 1, staleMs: 2 }, wait: { seconds: 30, maxSeconds: 60, maxIdle: 2 },
    capture: { lines: 10, maxLines: 20 }, tmux: { postPasteMs: 40, enterPresses: 2, badges: false, bogus: 1 },
    harnesses: { shell: { bin: "sh", ready: "^\\$ $", default: true } }, unknownKey: true,
  }
  const legacyText = `{ /* old comment */\n${JSON.stringify(legacy).slice(1)}`
  const dir = await home({ "settings.jsonc": legacyText })
  const before = await snapshot(dir)
  const copy = await copyLegacySettings(dir)
  assert.equal(copy.published, join(dir, "config.jsonc"))
  assert.deepEqual(copy.copied, ["notifySeconds", "notifyOverrides", "readMax", "wait.seconds", "wait.maxSeconds", "wait.maxIdle",
    "capture.lines", "capture.maxLines", "tmux.postPasteMs", "tmux.enterPresses", "tmux.badges", "harnesses"])
  assert.deepEqual(copy.skipped.map(({ key }) => key).sort(), ["boardRoot", "lock", "tmux.bogus", "unknownKey"])
  assert.deepEqual(await snapshot(dir), { ...before, "config.jsonc": await readFile(join(dir, "config.jsonc"), "utf8") })
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.equal(settings.readMax, 4)
  assert.equal(settings.notifySeconds, 9)
  assert.deepEqual(settings.notifyOverrides, { Review: 2 })
  assert.deepEqual(settings.wait, { seconds: 30, maxSeconds: 60, maxIdle: 2 })
  assert.equal(settings.tmux.postPasteMs, 40)
  assert.equal(settings.tmux.badges, false)
  assert.equal(settings.harnesses.declared["shell"]?.bin, "sh")
  // Second run keeps the published file and the old sources bytes.
  const published = await readFile(join(dir, "config.jsonc"), "utf8")
  const again = await copyLegacySettings(dir)
  assert.equal(again.published, null)
  assert.match(again.skipped[0]?.reason ?? "", /config\.jsonc already exists/)
  assert.equal(await readFile(join(dir, "config.jsonc"), "utf8"), published)
  assert.equal(await readFile(join(dir, "settings.jsonc"), "utf8"), before["settings.jsonc"])

  for (const name of ["config.json", "config.jsonc"]) {
    const blocked = await home({ [name]: "{}", "settings.json": JSON.stringify({ readMax: 3 }) })
    const result = await copyLegacySettings(blocked)
    assert.equal(result.published, null)
    assert.deepEqual(await snapshot(blocked), { [name]: "{}", "settings.json": "{\"readMax\":3}" })
  }

  const malformed = await home({ "settings.json": "{ not json" })
  const broken = await copyLegacySettings(malformed)
  assert.equal(broken.published, null)
  assert.match(broken.skipped[0]?.reason ?? "", /unreadable old settings/)
  assert.deepEqual(await snapshot(malformed), { "settings.json": "{ not json" })

  const partial = await home({ "settings.json": JSON.stringify({ readMax: 1001, notifySeconds: 12 }) })
  const limited = await copyLegacySettings(partial)
  assert.deepEqual(limited.copied, ["notifySeconds"])
  assert.deepEqual(limited.skipped.map(({ key }) => key), ["readMax"])
  assert.match(limited.skipped[0]?.reason ?? "", /readMax must be an integer from 0 to 1000/)
  assert.equal((await resolveSettings({ TTT_HOME: partial })).notifySeconds, 12)

  // A pacing value that overflows even with neutral siblings is refused; the safe sibling still copies.
  const aggregate = await home({ "settings.json": JSON.stringify({ tmux: { postPasteMs: 500, enterPresses: 9007199254740991 } }) })
  const overflow = await copyLegacySettings(aggregate)
  assert.equal(overflow.published, null)
  assert.deepEqual(overflow.copied, [])
  assert.deepEqual(overflow.skipped.map(({ key }) => key), ["tmux"])
  assert.match(overflow.skipped[0]?.reason ?? "", /coupled pacing group not copied/)
  assert.deepEqual(await snapshot(aggregate), { "settings.json": "{\"tmux\":{\"postPasteMs\":500,\"enterPresses\":9007199254740991}}" })

  // Zero paste is individually safe with the maximum number of presses; the loader accepts the pair.
  const pair = await home({ "settings.json": JSON.stringify({ tmux: { postPasteMs: 0, enterPresses: 9007199254740991 } }) })
  const paired = await copyLegacySettings(pair)
  assert.deepEqual(paired.copied, ["tmux.postPasteMs", "tmux.enterPresses"])
  assert.deepEqual(paired.skipped, [])
  assert.equal((await resolveSettings({ TTT_HOME: pair })).tmux.enterPresses, 9007199254740991)
})

test("combined legacy pacing is validated as a whole, not key by key", async() => {
  const dir = await home({ "settings.json": JSON.stringify({ tmux: { postPasteMs: 1, enterPresses: 100_000_000_000_000 } }) })
  const copy = await copyLegacySettings(dir)
  assert.deepEqual(copy.copied, ["tmux.postPasteMs", "tmux.enterPresses"])
  assert.deepEqual(copy.skipped, [])
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.equal(settings.tmux.postPasteMs, 1)
  assert.equal(settings.tmux.enterPresses, 100_000_000_000_000)
})

test("many independent invalid values still copy every valid sibling", async() => {
  const dir = await home({ "settings.json": JSON.stringify({ readMax: 1001, notifySeconds: -1, notifyOverrides: { Review: 2 },
    wait: { seconds: -1, maxSeconds: -1, maxIdle: 0 }, capture: { lines: 0, maxLines: 0 },
    tmux: { postPasteMs: 1, enterPresses: 100_000_000_000_000 } }) })
  const copy = await copyLegacySettings(dir)
  assert.equal(copy.published, join(dir, "config.jsonc"))
  assert.deepEqual(copy.copied, ["notifyOverrides", "tmux.postPasteMs", "tmux.enterPresses"])
  assert.deepEqual(copy.skipped.map(({ key }) => key).sort(),
    ["capture.lines", "capture.maxLines", "notifySeconds", "readMax", "wait.maxIdle", "wait.maxSeconds", "wait.seconds"].sort())
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.deepEqual(settings.notifyOverrides, { Review: 2 })
  assert.equal(settings.tmux.postPasteMs, 1)
  assert.equal(settings.tmux.enterPresses, 100_000_000_000_000)
})

test("a scalar failure does not discard coupled valid pacing", async() => {
  const dir = await home({ "settings.json": JSON.stringify({ readMax: 1001, wait: { seconds: -1 }, notifySeconds: 12,
    tmux: { postPasteMs: 1, enterPresses: 100_000_000_000_000 } }) })
  const copy = await copyLegacySettings(dir)
  assert.equal(copy.published, join(dir, "config.jsonc"))
  assert.deepEqual(copy.copied, ["notifySeconds", "tmux.postPasteMs", "tmux.enterPresses"])
  assert.deepEqual(copy.skipped.map(({ key }) => key), ["readMax", "wait.seconds"])
  const settings = await resolveSettings({ TTT_HOME: dir })
  assert.equal(settings.readMax, 10)
  assert.equal(settings.notifySeconds, 12)
  assert.equal(settings.tmux.postPasteMs, 1)
  assert.equal(settings.tmux.enterPresses, 100_000_000_000_000)
})

test("a config.json that appears during staging is never shadowed by a new config.jsonc", async(t) => {
  const dir = await home({ "settings.json": JSON.stringify({ readMax: 7 }) })
  const probe = await open(dir, "r")
  const proto = Object.getPrototypeOf(probe) as { writeFile: (data: string) => Promise<void> }
  const real = proto.writeFile
  await probe.close()
  t.mock.method(proto, "writeFile", async function(this: object, data: string) {
    await writeFile(join(dir, "config.json"), "{}")
    return real.call(this, data)
  })
  const copy = await copyLegacySettings(dir)
  assert.equal(copy.published, null)
  assert.match(copy.skipped[0]?.reason ?? "", /appeared during publication/)
  assert.equal(await readFile(join(dir, "config.json"), "utf8"), "{}")
  await assert.rejects(readFile(join(dir, "config.jsonc"), "utf8"))
  assert.equal((await readdir(dir)).some((name) => name.endsWith(".stage")), false)
})

test("a staging-unlink failure still reports the published config and keeps both links", async(t) => {
  const dir = await home({ "settings.json": JSON.stringify({ readMax: 6 }) })
  const before = await snapshot(dir)
  const original = fsp.unlink
  let hits = 0
  const unlinkMock = t.mock.method(fsp, "unlink", async() => {
    hits += 1
    throw Object.assign(new Error("injected stage unlink"), { code: "EACCES" })
  })
  syncBuiltinESMExports()
  try {
    const copy = await copyLegacySettings(dir)
    assert.equal(hits, 1)
    assert.equal(copy.published, join(dir, "config.jsonc"))
    assert.match(copy.stagingCleanupFailure ?? "", /injected stage unlink/)
    assert.equal(await readFile(join(dir, "settings.json"), "utf8"), before["settings.json"])
    const published = await stat(join(dir, "config.jsonc"))
    const stage = (await readdir(dir)).find((name) => name.endsWith(".stage"))
    assert.ok(stage !== undefined)
    assert.equal((await stat(join(dir, stage))).ino, published.ino)
  } finally {
    unlinkMock.mock.restore()
    syncBuiltinESMExports()
    assert.equal(fsp.unlink, original)
  }
})

test("a directory flush failure after publication keeps the config and names the published path", async(t) => {
  const dir = await home({ "settings.json": JSON.stringify({ readMax: 3 }) })
  const probe = await open(dir, "r")
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  const real = proto.sync
  await probe.close()
  let failed = false
  t.mock.method(proto, "sync", async function(this: { stat: () => Promise<{ isDirectory: () => boolean }> }) {
    if (!failed && (await this.stat()).isDirectory()) {
      failed = true
      throw Object.assign(new Error("injected directory flush failure"), { code: "EACCES" })
    }
    return real.call(this)
  })
  await assert.rejects(copyLegacySettings(dir), /config published at .*directory flush failed/)
  assert.deepEqual(JSON.parse(await readFile(join(dir, "config.jsonc"), "utf8")), { readMax: 3 })
  assert.equal((await resolveSettings({ TTT_HOME: dir })).readMax, 3)
})

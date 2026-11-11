import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { CliError } from "../src/cli-error.ts"
import { layoutRecord, parseLayout, serializeLayout, writeExportedText } from "../src/layout.ts"
import { parseSessionRecordText, serializeSessionRecord, sessionRecordData } from "../src/session-record.ts"
import type { Layout } from "../src/layout.ts"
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

test("layoutRecord keeps exact JSONC bytes and derives canonical data", () => {
  const record = layoutRecord(FIX, "/tmp/a.jsonc")
  assert.equal(record.content, FIX, "comments, trailing commas and spacing are untouched")
  assert.equal(record.version, 1)
  assert.equal(record.sourceSession, "A")
  const parsed = parseLayout(FIX, "/tmp/a.jsonc")
  assert.equal(parsed.cwd, join(homedir(), "work"), "the stored model uses the expanded cwd")
  assert.deepEqual(JSON.parse(record.data), parsed)
  assert.equal(layoutRecord(FIX, "/tmp/a.jsonc").data, record.data, "canonical data is deterministic")
})

test("parseLayout refuses every schema violation with the file name", () => {
  const rejects = (text: string, pattern: RegExp): void => {
    assert.throws(() => parseLayout(text, "/tmp/bad.jsonc"), (error: unknown) => {
      assert.ok(error instanceof CliError)
      assert.equal(error.exitCode, 2)
      assert.match(error.message, pattern)
      return true
    })
  }
  rejects("{ \"version\": 2, \"windows\": [] }", /version must be 1/)
  rejects("{ \"version\": 1, \"windows\": [], \"extra\": true }", /unknown key layout\.extra/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"A\" }, { \"name\": \"A\" }] }", /appears twice/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"A\", \"panes\": [{ \"agent\": true }, { \"agent\": true }] }] }", /at most one/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"A\", \"panes\": [{ \"agent\": \"A\" }] }] }", /seats agent "A" twice/)
  rejects(`{ "version": 1, "windows": [{ "name": "A", "layout": "${TWO_CELL}", "panes": [{ "command": "sh" }] }] }`, /has 1 entries but the layout has 2 cells/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"A\", \"panes\": [{ \"command\": \"sh\" }, { \"command\": \"sh\" }] }] }", /has 2 panes but no layout string/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"A\", \"harness\": \"claude\" }] }", /harness moved to windows\[0\]\.panes\[j\]\.harness/)
  rejects("{ \"version\": 1, \"windows\": [{ \"name\": \"bad name\" }] }", /bad name/)
  rejects("{ \"version\": 1 ", /UnexpectedEndOfString|UnexpectedEndOfComment|at offset/)
})

test("serializeLayout round-trips the validated model", () => {
  const layout: Layout = { version: 1, profile: "agents", windows: [{ name: "A", panes: [{ command: null, agent: true }] }] }
  const text = serializeLayout(layout)
  assert.equal(text, `${JSON.stringify(layout, null, 2)}\n`)
  assert.deepEqual(parseLayout(text, "/tmp/a.jsonc"), layout)
})

test("writeExportedText publishes exact bytes and refuses an existing path unless forced", async() => {
  const root = await scratch()
  const path = join(root, "layout.jsonc")
  await writeExportedText(path, FIX, { force: false })
  assert.equal(await readFile(path, "utf8"), FIX)
  await assert.rejects(writeExportedText(path, "{}\n", { force: false }), /already exists/)
  assert.equal(await readFile(path, "utf8"), FIX)
  await writeExportedText(path, "{}\n", { force: true })
  assert.equal(await readFile(path, "utf8"), "{}\n")
  assert.deepEqual((await readdir(root)).sort(), ["layout.jsonc"], "no temporary file remains")
  await assert.rejects(writeExportedText(join(root, "missing", "x.jsonc"), "x", { force: true }))
  assert.deepEqual((await readdir(root)).sort(), ["layout.jsonc"], "a failed publish leaves no staging file")
})

test("session-record text parsing, serialization and canonical data", () => {
  const text = serializeSessionRecord(RECORD)
  assert.deepEqual(parseSessionRecordText(text, "/tmp/session.json"), RECORD)
  assert.deepEqual(JSON.parse(sessionRecordData(RECORD)), RECORD)
  assert.throws(() => parseSessionRecordText("{", "/tmp/session.json"), (error: unknown) => error instanceof CliError && /session\.json/.test(error.message))
  assert.throws(() => parseSessionRecordText("{ \"version\": 2 }", "/tmp/session.json"), /version must be 1/)
  assert.throws(() => parseSessionRecordText(JSON.stringify({ ...RECORD, hookBin: "" }), "/tmp/session.json"), /hookBin must be a non-empty string/)
})

test("a layout read from a file keeps the source bytes for import", async() => {
  const root = await scratch()
  const path = join(root, "A.jsonc")
  await writeFile(path, FIX, "utf8")
  const record = layoutRecord(await readFile(path, "utf8"), path)
  assert.equal(record.content, FIX)
  assert.equal(record.sourceSession, "A")
})

const BIN = new URL("../src/ttt.ts", import.meta.url).pathname

test("layout and record import/export refuse stale revisions and preserve bytes", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const home = await mkdtemp(join(tmpdir(), "ttt-layout-cmd-"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  const run = async(...args: string[]): Promise<string> => (await execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root })).stdout
  const fails = async(code: number, ...args: string[]): Promise<void> => {
    await assert.rejects(execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root }), (error: unknown) => {
      assert.equal((error as { code?: number }).code, code, args.join(" "))
      return true
    })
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
  } finally {
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

test("a legacy JSON home refuses stored layouts and points to migrate", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const home = await mkdtemp(join(tmpdir(), "ttt-layout-legacy-"))
  await mkdir(join(home, "boards", "demo"), { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  const source = join(root, "A.jsonc")
  await writeFile(source, FIX, "utf8")
  try {
    await assert.rejects(execFileAsync(process.execPath, [BIN, "tmux", "layout", "import", source], { env, cwd: root }), (error: unknown) => {
      const failure = error as { code?: number; stderr?: string }
      assert.equal(failure.code, 4)
      assert.match(failure.stderr ?? "", /run ttt migrate first \(MIGRATION_REQUIRED\)/)
      return true
    })
  } finally {
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

test("restore with a missing layout refuses before any tmux work", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const tmuxDir = await mkdtemp(join(tmpdir(), "ttt-restore-tmux-"))
  const home = await mkdtemp(join(tmpdir(), "ttt-restore-home-"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home, TMUX_TMPDIR: tmuxDir }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  try {
    await assert.rejects(execFileAsync(process.execPath, [BIN, "tmux", "restore", "missing", "--as", "ghost"], { env, cwd: root }), (error: unknown) => {
      const failure = error as { code?: number; stderr?: string }
      assert.equal(failure.code, 2)
      assert.match(failure.stderr ?? "", /no layout named missing \(run: ttt tmux layouts\)/)
      return true
    })
    const exists = await execFileAsync("tmux", ["has-session", "-t", "ghost"], { env }).then(() => true, () => false)
    assert.equal(exists, false, "a refused restore never creates the session")
  } finally {
    await execFileAsync("tmux", ["kill-server"], { env }).catch(() => undefined)
    await execFileAsync(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(tmuxDir, { recursive: true, force: true })
  }
})

test("migrate reports untransferred layouts and session records with their import commands", { timeout: 120_000 }, async() => {
  const home = await mkdtemp(join(tmpdir(), "ttt-migrate-report-"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home }
  delete env["TMUX"]
  delete env["TMUX_PANE"]
  try {
    await mkdir(join(home, "boards"), { recursive: true })
    const layoutPath = join(home, "layouts", "A.jsonc")
    await mkdir(join(home, "layouts"), { recursive: true })
    await writeFile(layoutPath, FIX, "utf8")
    const recordPath = join(home, "sessions", "A", "session.json")
    await mkdir(join(home, "sessions", "A"), { recursive: true })
    await writeFile(recordPath, serializeSessionRecord(RECORD), "utf8")
    const out = await execFileAsync(process.execPath, [BIN, "migrate", "--dry-run"], { env })
    assert.match(out.stdout, /untransferred layouts and session records/)
    assert.ok(out.stdout.includes(`ttt tmux layout import ${JSON.stringify(layoutPath)}`), out.stdout)
    assert.ok(out.stdout.includes(`ttt tmux record import ${JSON.stringify(recordPath)}`), out.stdout)
    assert.deepEqual((await readdir(home)).sort(), ["boards", "layouts", "sessions"], "dry-run writes nothing")
  } finally { await rm(home, { recursive: true, force: true }) }
})

test("a mid-build tmux fault reports created windows and the real cleanup", { timeout: 120_000 }, async() => {
  const root = await scratch()
  const home = await mkdtemp(join(tmpdir(), "ttt-layout-fault-"))
  const socket = `ttt-layout-fault-${process.pid}`
  const tmux = async(...args: string[]): Promise<string> => (await execFileAsync("tmux", ["-L", socket, ...args])).stdout.trim()
  const socketPath = await tmux("-f", "/dev/null", "new-session", "-d", "-s", "keep", "sh").then(() => tmux("display-message", "-p", "#{socket_path}"))
  const env: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home, TMUX: `${socketPath},0,0` }
  delete env["TMUX_PANE"]
  const run = async(...args: string[]): Promise<string> => (await execFileAsync(process.execPath, [BIN, ...args], { env, cwd: root })).stdout
  try {
    const source = join(root, "D.jsonc")
    await writeFile(source, JSON.stringify({ version: 1, session: "D", windows: [
      { name: "A", panes: [{ command: "sh" }] },
      { name: "B", layout: TWO_CELL, panes: [{ command: "sh" }, { command: "sh" }] },
    ] }), "utf8")
    await run("tmux", "layout", "import", source)
    // A real tmux fault after both windows exist: the wrapper fails only select-layout.
    const real = (await execFileAsync("which", ["tmux"])).stdout.trim()
    const bin = join(root, "bin")
    await mkdir(bin, { recursive: true })
    const wrapper = join(bin, "tmux")
    await writeFile(wrapper, `#!/bin/sh\nfor arg do\n  if [ "$arg" = "select-layout" ]; then echo "injected select-layout failure" >&2; exit 1; fi\ndone\nexec ${JSON.stringify(real)} "$@"\n`, "utf8")
    await chmod(wrapper, 0o755)
    await assert.rejects(execFileAsync(process.execPath, [BIN, "tmux", "restore", "D", "--as", "doomed"], { env: { ...env, PATH: `${bin}:${process.env["PATH"] ?? ""}` }, cwd: root }),
      (error: { stderr?: string }) => /created before the fault: A, B[^]*session removed[^]*injected select-layout failure/.test(error.stderr ?? ""))
    await assert.rejects(tmux("has-session", "-t", "doomed"))
    assert.equal(await tmux("has-session", "-t", "keep").then(() => "alive"), "alive", "an unrelated session is never touched")
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(home, { recursive: true, force: true })
  }
})

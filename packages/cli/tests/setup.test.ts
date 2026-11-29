import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { CliError } from "../src/cli-error.ts"
import { setup } from "../src/commands/setup.ts"
import { setupPaths } from "../src/settings.ts"
import type { SetupPaths } from "../src/settings.ts"

const ROOTS: string[] = []
afterAll(async() => { for (const root of ROOTS) await rm(root, { recursive: true, force: true }) })

const CLAUDE = `{
  "env": { "KEEP": "1" },
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "echo hi", "timeout": 5 }] }
    ]
  }
}
`
const CODEX = `{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "echo hi", "timeout": 5 }] }
    ]
  }
}
`
const OPENCODE = `{
  // keep this comment
  "share": "disabled",
  "plugins": [
    { "package": "/other/plugin" }, // keep the other plugin
  ]
}
`
const execFileAsync = promisify(execFile)
const CONFIG_TOML = "model = \"kept\"\n\n[[unrelated]]\nname = \"nearby\"\n"

interface Scratch {
  paths: SetupPaths
  user: Record<"claude" | "codex" | "opencode", string>
  project: Record<"claude" | "codex" | "opencode", string>
}

async function scratch(): Promise<Scratch> {
  const root = await mkdtemp(join(tmpdir(), "ttt-setup-"))
  ROOTS.push(root)
  const home = join(root, "home")
  const project = join(root, "project")
  const user = {
    claude: join(home, ".claude", "settings.json"),
    codex: join(home, ".codex", "hooks.json"),
    opencode: join(home, ".config", "opencode", "opencode.jsonc"),
  }
  const projectFiles = {
    claude: join(project, ".claude", "settings.json"),
    codex: join(project, ".codex", "hooks.json"),
    opencode: join(project, "opencode.jsonc"),
  }
  for (const [file, text] of [[user.claude, CLAUDE], [user.codex, CODEX], [user.opencode, OPENCODE],
    [projectFiles.claude, CLAUDE], [projectFiles.codex, CODEX], [projectFiles.opencode, OPENCODE]] as const) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  await writeFile(join(home, ".codex", "config.toml"), CONFIG_TOML)
  return {
    paths: { home, cwd: project, codexHome: join(home, ".codex"), xdgConfigHome: join(home, ".config") },
    user,
    project: projectFiles,
  }
}

async function run(paths: SetupPaths, ...args: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true }
  try {
    await setup(args, paths, join(paths.home, ".ttt"))
    return { code: 0, out: chunks.join("") }
  } catch(error) {
    if (!(error instanceof CliError)) throw error
    return { code: error.exitCode, out: chunks.join("") }
  } finally {
    process.stdout.write = write
  }
}

async function installedEquals(paths: SetupPaths, harness: "claude" | "codex" | "opencode", file: string, project = false): Promise<void> {
  const before = await readFile(file, "utf8")
  const args = project ? [harness, "--project"] : [harness]
  const first = await run(paths, ...args)
  assert.equal(first.code, 0)
  assert.ok(first.out.includes(`updated ${file}`), first.out)
  const installed = await readFile(file, "utf8")
  assert.notEqual(installed, before)
  if (harness === "opencode") {
    assert.match(installed, /opencode-plugin/)
    assert.match(installed, /\/\/ keep this comment/)
    assert.match(installed, /\/\/ keep the other plugin/)
  } else {
    assert.match(installed, new RegExp(`ttt hook ${harness}`))
    const data = JSON.parse(installed) as unknown as { hooks: { UserPromptSubmit: { hooks: { command: string; timeout: number }[] }[] } }
    const entry = data.hooks.UserPromptSubmit.at(-1)?.hooks[0]
    assert.ok(entry)
    assert.equal(entry.command, `ttt hook ${harness}`)
    assert.equal(entry.timeout, 20)
    // REQ-41: Claude also watches its trigger at SessionStart and wakes on FileChanged.
    const events = Object.keys((JSON.parse(installed) as { hooks: object }).hooks)
    assert.deepEqual(events, harness === "claude" ? ["UserPromptSubmit", "SessionStart", "FileChanged", "SessionEnd"] : ["UserPromptSubmit"])
    if (harness === "claude") {
      assert.match(installed, /\{"hooks":\[\{"type":"command","command":"ttt hook claude --watch","timeout":20\}\]\}/)
      assert.match(installed, /\{"hooks":\[\{"type":"command","command":"ttt hook claude --wake","timeout":20,"asyncRewake":true\}\]\}/)
    }
  }
  assert.deepEqual(await run(paths, ...args), { code: 0, out: "unchanged\n" })
  assert.equal((await run(paths, ...args, "--remove")).code, 0)
  assert.equal(await readFile(file, "utf8"), before)
  assert.deepEqual(await run(paths, ...args, "--remove"), { code: 0, out: "unchanged\n" })
}

test("ACC-52 setup installs once, removes byte-exactly and leaves unrelated files alone", async() => {
  const { paths, user } = await scratch()
  for (const harness of ["claude", "codex", "opencode"] as const) await installedEquals(paths, harness, user[harness])
  assert.equal(await readFile(join(paths.home, ".codex", "config.toml"), "utf8"), CONFIG_TOML)
  assert.match((await run(paths, "codex")).out, /run \/hooks in Codex once to trust the TTT hook/)
  // ACC-64/70: removal deletes the wake folder even when no file changed.
  await mkdir(join(paths.home, ".ttt", "wake"), { recursive: true })
  assert.deepEqual(await run(paths, "claude", "--remove"), { code: 0, out: "unchanged\n" })
  assert.equal(await stat(join(paths.home, ".ttt", "wake")).catch(() => null), null)
  assert.equal((await run(paths, "codex", "--remove")).code, 0)
  // An upgrade moves the package: the entry names a stable copy, and old package-path entries are replaced, not doubled.
  const legacy = "{ \"plugins\": [{ \"package\": \"/gone/node_modules/@tasarren/ttt/opencode-plugin\" }, \"/src/packages/cli/opencode-plugin\", { \"package\": \"/other/plugin\" }] }\n"
  await writeFile(user.opencode, legacy)
  assert.equal((await run(paths, "opencode")).code, 0)
  const copy = join(paths.home, ".ttt", "opencode-plugin")
  assert.deepEqual(JSON.parse(await readFile(user.opencode, "utf8")), { plugins: [{ package: "/other/plugin" }, { package: copy }] })
  assert.match(await readFile(join(copy, "index.mjs"), "utf8"), /ttt", \["hook", "opencode"/)
  assert.deepEqual(await run(paths, "opencode"), { code: 0, out: "unchanged\n" })
  // Antigravity: one named `ttt` group with PreInvocation and Stop, added once and removed byte-exactly;
  // the one-hook group of an earlier setup is upgraded in place.
  const agy = join(paths.home, ".gemini", "config", "hooks.json")
  const handler = [{ type: "command", command: "ttt hook antigravity", timeout: 20 }]
  await mkdir(dirname(agy), { recursive: true })
  await writeFile(agy, CODEX)
  assert.equal((await run(paths, "antigravity")).out, `updated ${agy}\n`)
  assert.deepEqual((JSON.parse(await readFile(agy, "utf8")) as { ttt: unknown }).ttt, { PreInvocation: handler, Stop: handler })
  assert.deepEqual(await run(paths, "antigravity"), { code: 0, out: "unchanged\n" })
  const installed = await readFile(agy, "utf8")
  await writeFile(agy, installed.replace(/"Stop":\[[^\]]*\]/, "").replace(/\],\}/, "]}"))
  assert.equal((await run(paths, "antigravity")).out, `updated ${agy}\n`)
  assert.equal(await readFile(agy, "utf8"), installed)
  assert.equal((await run(paths, "antigravity", "--remove")).code, 0)
  assert.equal(await readFile(agy, "utf8"), CODEX)
})

test("ACC-52 project scope changes only the project file and removes byte-exactly", async() => {
  const { paths, user, project } = await scratch()
  for (const harness of ["claude", "codex", "opencode"] as const) {
    const before = await readFile(user[harness], "utf8")
    await installedEquals(paths, harness, project[harness], true)
    assert.equal(await readFile(user[harness], "utf8"), before)
  }
})

test("S1-S3 setup with no harness: installed ones for the user, all four at the project root from a subfolder", async() => {
  const { paths, user, project } = await scratch()
  const root = paths.cwd
  await execFileAsync("git", ["init", "-q", root])
  const sub = join(root, "src", "deep")
  await mkdir(sub, { recursive: true })
  const all = [user.claude, user.codex, user.opencode]
  const before = await Promise.all(all.map((file) => readFile(file, "utf8")))
  assert.deepEqual(await run(paths), { code: 0, out: `updated ${user.claude}\nupdated ${user.codex}\nrun /hooks in Codex once to trust the TTT hook\nupdated ${user.opencode}\nskipped antigravity: not installed\n` })
  assert.deepEqual(await run(paths), { code: 0, out: `unchanged ${user.claude}\nunchanged ${user.codex}\nunchanged ${user.opencode}\nskipped antigravity: not installed\n` })
  assert.equal((await run(paths, "--remove")).code, 0)
  assert.deepEqual(await Promise.all(all.map((file) => readFile(file, "utf8"))), before)
  const agy = join(root, ".agents", "hooks.json")
  const inSub = { ...paths, cwd: sub }
  assert.deepEqual(await run(inSub, "--project"), { code: 0, out: `updated ${project.claude}\nupdated ${project.codex}\nrun /hooks in Codex once to trust the TTT hook\nupdated ${project.opencode}\nupdated ${agy}\n` })
  assert.equal((await run(inSub, "opencode", "--project")).out, "unchanged\n", "a named harness also targets the root")
  assert.equal((await run(inSub, "--project", "--remove")).code, 0)
  assert.equal(await readFile(project.claude, "utf8"), CLAUDE)
  // A worktree's harnesses read the worktree's own files, so --project writes there, not in the main checkout.
  const git = (...args: string[]) => execFileAsync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args])
  await git("commit", "-q", "--allow-empty", "-m", "base")
  const tree = join(dirname(root), "wt")
  await git("worktree", "add", "-q", tree)
  await mkdir(join(tree, "lib"))
  assert.equal((await run({ ...paths, cwd: join(tree, "lib") }, "claude", "--project")).out, `updated ${join(tree, ".claude", "settings.json")}\n`)
  assert.equal(await readFile(project.claude, "utf8"), CLAUDE)
})

test("ACC-52 unparsable files are refused unchanged with exit 2", async() => {
  const { paths, user } = await scratch()
  for (const [file, text] of [[user.claude, "{ \"hooks\": "], [user.opencode, "{ // open\n \"plugins\": [, }\n"]] as const) {
    await writeFile(file, text)
    assert.deepEqual(await run(paths, file.endsWith(".jsonc") ? "opencode" : "claude"), { code: 2, out: "" })
    assert.equal(await readFile(file, "utf8"), text)
  }
})

test("setup paths read the harness environment and prefer the existing OpenCode file", async() => {
  const root = await mkdtemp(join(tmpdir(), "ttt-setup-env-"))
  ROOTS.push(root)
  const home = join(root, "home")
  const project = join(root, "project")
  const xdg = join(root, "xdg")
  const directory = join(xdg, "opencode")
  await mkdir(directory, { recursive: true })
  const json = join(directory, "opencode.json")
  const jsonc = join(directory, "opencode.jsonc")
  const explicit = join(root, "explicit.jsonc")
  await writeFile(json, "{}\n")
  await writeFile(explicit, "{}\n")
  const paths = setupPaths({ HOME: home, CODEX_HOME: join(root, "codex"), XDG_CONFIG_HOME: xdg }, project)
  assert.deepEqual(paths, { home: resolve(home), cwd: resolve(project), codexHome: resolve(join(root, "codex")), xdgConfigHome: resolve(xdg) })
  assert.equal((await run(paths, "opencode")).code, 0)
  assert.match(await readFile(json, "utf8"), /opencode-plugin/)
  assert.equal((await run(paths, "opencode", "--remove")).code, 0)
  await writeFile(jsonc, "{}\n")
  assert.equal((await run(paths, "opencode")).code, 0)
  assert.match(await readFile(jsonc, "utf8"), /opencode-plugin/)
  assert.doesNotMatch(await readFile(json, "utf8"), /opencode-plugin/)
  const configured = setupPaths({ HOME: home, XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG: explicit }, project)
  assert.equal(configured.opencodeConfig, resolve(explicit))
  assert.equal((await run(configured, "opencode")).code, 0)
  assert.match(await readFile(explicit, "utf8"), /opencode-plugin/)
})

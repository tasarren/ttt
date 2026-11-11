import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "vitest"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const root = fileURLToPath(new URL("../../../", import.meta.url))

test("release preflight rejects wrong tags, stale versions, and a tag on another commit", async() => {
  await mkdir(join(root, ".orchestrator/tmp"), { recursive: true })
  const work = await mkdtemp(join(root, ".orchestrator/tmp/release-guard-"))
  try {
    for (const path of [".orchestrator/scripts", "packages/cli/src", "skills/ttt"]) await mkdir(join(work, path), { recursive: true })
    for (const path of [".orchestrator/scripts/verify-release.mjs", ".orchestrator/scripts/sync-version.mjs", "packages/cli/package.json", "packages/cli/src/version.ts", "skills/ttt/SKILL.md"]) await cp(join(root, path), join(work, path))
    const pkg = JSON.parse(await readFile(join(work, "packages/cli/package.json"), "utf8")) as { version: string }
    const git = async(...args: string[]): Promise<void> => { await exec("git", ["-c", "user.name=Release test", "-c", "user.email=test@localhost", ...args], { cwd: work }) }
    const verify = async(tag: string): Promise<string> => (await exec(process.execPath, [".orchestrator/scripts/verify-release.mjs", tag], { cwd: work })).stdout
    await git("init", "--quiet")
    await git("add", ".")
    await git("commit", "--quiet", "-m", "fixture")
    await git("tag", `v${pkg.version}`)
    assert.match(await verify(`v${pkg.version}`), /Release preflight passed/)
    await assert.rejects(verify("v9.9.9"), /!= package/)
    await assert.rejects(verify(pkg.version), /!= package/)
    await writeFile(join(work, "packages/cli/src/version.ts"), "stale")
    await assert.rejects(verify(`v${pkg.version}`), /is stale/)
    await git("add", ".")
    await git("commit", "--quiet", "-m", "different commit")
    await cp(join(root, "packages/cli/src/version.ts"), join(work, "packages/cli/src/version.ts"))
    await assert.rejects(verify(`v${pkg.version}`), /release tag must identify the checked-out commit/)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test("the packed candidate carries every runtime asset and runs outside the checkout", async() => {
  await mkdir(join(root, ".orchestrator/tmp"), { recursive: true })
  const work = await mkdtemp(join(root, ".orchestrator/tmp/release-proof-"))
  try {
    const destination = join(work, "pack")
    await mkdir(destination)
    await exec("pnpm", ["--filter", "@tasarren/ttt", "pack", "--pack-destination", destination], { cwd: root })
    const [tarball] = (await import("node:fs/promises").then(({ readdir }) => readdir(destination))).filter((name) => name.endsWith(".tgz"))
    assert.ok(tarball !== undefined, "pnpm pack produced a tarball")
    const entries = (await exec("tar", ["-tzf", join(destination, tarball)])).stdout.split("\n")
    for (const asset of ["package/dist/ttt.mjs", "package/dist/database.mjs", "package/dist/daemon-worker.mjs", "package/skills/ttt/SKILL.md"]) {
      assert.ok(entries.includes(asset), asset)
    }
    assert.ok(entries.some((entry) => /^package\/migrations\/[^/]+\/migration\.sql$/.test(entry)), "generated migration asset")
    const installed = join(work, "installed")
    await mkdir(installed)
    await exec("tar", ["-xzf", join(destination, tarball), "-C", installed])
    const home = join(work, "home")
    const env = { ...process.env, TTT_HOME: home }
    delete env["TMUX"]
    delete env["TMUX_PANE"]
    const help = await exec(process.execPath, [join(installed, "package", "dist", "ttt.mjs"), "--help"], { cwd: work, env })
    assert.match(help.stdout, /ttt tmux/)
    const status = await exec(process.execPath, [join(installed, "package", "dist", "ttt.mjs"), "daemon", "status"], { cwd: work, env })
    assert.equal(JSON.parse(status.stdout).state, "stopped")
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test("the shipped inventory has no retired web, notifier or prune runtime", async() => {
  for (const path of ["packages/cli/src/web.ts", "packages/cli/src/commands/notify.ts", "packages/cli/src/commands/prune.ts", "packages/webapp"]) {
    await assert.rejects(access(join(root, path)), (error: { code?: string }) => error.code === "ENOENT", path)
  }
  const pkg = JSON.parse(await readFile(join(root, "packages/cli/package.json"), "utf8")) as { bin: Record<string, string> }
  assert.deepEqual(Object.keys(pkg.bin), ["ttt"], "one public executable")
  const { USAGE } = await import("../src/main.ts")
  for (const retired of ["_notify", "ttt prune", "ttt web"]) assert.doesNotMatch(USAGE, new RegExp(retired.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&")))
})

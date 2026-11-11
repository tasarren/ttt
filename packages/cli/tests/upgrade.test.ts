import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vitest"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { sql } from "drizzle-orm"
import { openReader } from "@ttt/board"

import { RecoveryStore } from "../src/client/recovery.ts"
import { daemonSettings } from "../src/settings.ts"

const exec = promisify(execFile)
const root = fileURLToPath(new URL("../../../", import.meta.url))
const OLD_SHA256 = "90b4bcabd0e9cdc9d4f0c5e760100b9333b9e395738b665079b31b7538946024"

type Run = { stdout: string }
const run = async(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Run> => {
  try {
    return { stdout: (await exec(process.execPath, [bin, ...args], { cwd, env, maxBuffer: 8 * 1024 * 1024 })).stdout }
  } catch(error) {
    const stderr = (error as { stderr?: string }).stderr
    throw new Error(`${args.join(" ")}: ${stderr ?? String(error)}`, { cause: error })
  }
}

test("a packed v0.2.0 home upgrades offline, keeps receipts and survives backup and restore", { timeout: 300_000 }, async() => {
  const oldInput = process.env["TTT_V020_TARBALL"]
  assert.ok(oldInput !== undefined, "TTT_V020_TARBALL is required; there is no test-time download")
  assert.equal(createHash("sha256").update(await readFile(oldInput)).digest("hex"), OLD_SHA256)
  await mkdir(join(root, ".orchestrator/tmp"), { recursive: true })
  const work = await mkdtemp(join(root, ".orchestrator/tmp/release-proof-upgrade-"))
  const home = await mkdtemp(join(tmpdir(), "ttt-upgrade-home-"))
  const socket = `ttt-upgrade-${process.pid}`
  const tmux = async(...args: string[]): Promise<string> => (await exec("tmux", ["-L", socket, ...args], { cwd: work })).stdout.trim()
  try {
    const old = join(work, "old")
    const pack = join(work, "pack")
    const candidate = join(work, "candidate")
    for (const path of [old, pack, candidate]) await mkdir(path)
    await exec("tar", ["-xzf", oldInput, "-C", old])
    await exec("pnpm", ["--filter", "@tasarren/ttt", "pack", "--pack-destination", pack], { cwd: root })
    const [tarball] = (await readdir(pack)).filter((name) => name.endsWith(".tgz"))
    assert.ok(tarball !== undefined)
    const entries = (await exec("tar", ["-tzf", join(pack, tarball)])).stdout.split("\n")
    for (const asset of ["package/dist/ttt.mjs", "package/dist/database.mjs", "package/dist/daemon-worker.mjs", "package/skills/ttt/SKILL.md"]) {
      assert.ok(entries.includes(asset), asset)
    }
    assert.ok(entries.some((entry) => /^package\/migrations\/[^/]+\/migration\.sql$/.test(entry)), "generated migration asset")
    assert.match((await run(newBin, ["--help"], { ...process.env, TTT_HOME: home }, work)).stdout, /ttt tmux/)
    await exec("tar", ["-xzf", join(pack, tarball), "-C", candidate])
    const oldBin = join(old, "package", "dist", "ttt.mjs")
    const newBin = join(candidate, "package", "dist", "ttt.mjs")

    await tmux("-f", "/dev/null", "new-session", "-d", "-s", "work", "-n", "A", "-x", "120", "-y", "40", "sh")
    await tmux("new-window", "-t", "work", "-n", "B", "sh")
    await tmux("new-session", "-d", "-s", "other", "-n", "MAIN", "-x", "120", "-y", "40", "sh")
    await tmux("new-window", "-t", "other", "-n", "PEER", "sh")
    const socketPath = await tmux("display-message", "-p", "#{socket_path}")
    const panes = { A: await tmux("display-message", "-p", "-t", "work:A", "#{pane_id}"), B: await tmux("display-message", "-p", "-t", "work:B", "#{pane_id}"),
      MAIN: await tmux("display-message", "-p", "-t", "other:MAIN", "#{pane_id}"), PEER: await tmux("display-message", "-p", "-t", "other:PEER", "#{pane_id}") }
    const oldEnv = (pane: string): NodeJS.ProcessEnv => ({ ...process.env, TTT_HOME: home, TMUX: `${socketPath},0,0`, TMUX_PANE: pane })

    const hello = await run(oldBin, ["send", "B", "--", "hello from old"], oldEnv(panes.A), work)
    const helloId = /queued (ttt-\S+)/.exec(hello.stdout)?.[1]
    assert.ok(helloId !== undefined, hello.stdout)
    assert.match((await run(oldBin, ["read"], oldEnv(panes.B), work)).stdout, /hello from old/)
    await run(oldBin, ["ack", helloId, "--", "old handled"], oldEnv(panes.B), work)
    const cross = await run(oldBin, ["send", "MAIN", "--no-reply", "--", "cross from old"], oldEnv(panes.PEER), work)
    assert.match(cross.stdout, /queued/)
    assert.match((await run(oldBin, ["send", "A", "--no-reply", "--", "reply to A"], oldEnv(panes.B), work)).stdout, /queued/)
    await run(oldBin, ["tmux", "save", "team"], oldEnv(panes.A), work)

    const treeHash = async(directory: string): Promise<string> => {
      const hash = createHash("sha256")
      for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(entry.parentPath, entry.name)
        hash.update(path.slice(directory.length)).update(await readFile(path))
      }
      return hash.digest("hex")
    }
    const before = await treeHash(join(home, "boards"))

    const migrated = await run(newBin, ["migrate", "--backup"], { ...process.env, TTT_HOME: home }, work)
    assert.match(migrated.stdout, /imported 2 session\(s\)/)
    assert.match(migrated.stdout, /archive .*ttt-backup-.*\.zip/)
    assert.match(migrated.stdout, /ttt tmux layout import .*team\.jsonc/)
    assert.equal(await treeHash(join(home, "boards")), before, "sources stay until explicit cleanup")

    const candidateEnv: NodeJS.ProcessEnv = { ...process.env, TTT_HOME: home }
    delete candidateEnv["TMUX"]
    delete candidateEnv["TMUX_PANE"]
    assert.match((await run(newBin, ["--as", "Work:A", "read"], candidateEnv, work)).stdout, /reply to A/)
    assert.match((await run(newBin, ["--as", "Other:MAIN", "read"], candidateEnv, work)).stdout, /cross from old/)
    assert.match((await run(newBin, ["--as", "Work:A", "send", "Other:MAIN", "--no-reply", "--", "cross from new"], candidateEnv, work)).stdout, /queued/)
    assert.match((await run(newBin, ["--as", "Other:MAIN", "read"], candidateEnv, work)).stdout, /cross from new/)

    await run(newBin, ["daemon", "stop"], candidateEnv, work)
    const db = openReader(join(home, "ttt.sqlite"))
    const ids = db.read((tx) => tx.all<{ session_id: string; id: string; name: string }>(sql`select t.session_id, t.id, t.name from teammates t`))
    const a = ids.find((row) => row.name.toLowerCase() === "a")
    const b = ids.find((row) => row.name.toLowerCase() === "b")
    assert.ok(a !== undefined && b !== undefined)
    const requestId = randomUUID()
    const saved = await (await RecoveryStore.open(home)).publish({ v: 1, inputVersion: 1, resultVersion: 1, requestId,
      incarnation: db.incarnation, configRevision: (await daemonSettings({ ...process.env, TTT_HOME: home })).configRevision,
      caller: { mode: "explicit" }, op: "send", input: { actor: { sessionId: a.session_id, teammateId: a.id },
        targets: [{ sessionId: b.session_id, teammateId: b.id }], body: "pending", subject: null, priority: "normal",
        replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } })
    db.close()

    await run(newBin, ["db", "backup", join(work, "snapshot")], candidateEnv, work)
    await run(newBin, ["db", "restore", join(work, "snapshot")], candidateEnv, work)
    await run(newBin, ["daemon", "start"], candidateEnv, work)
    const restarted = JSON.parse((await run(newBin, ["daemon", "status"], candidateEnv, work)).stdout) as {
      application: { kind: string; incarnation?: string }
    }
    assert.equal(restarted.application.kind, "ready", JSON.stringify(restarted))
    assert.notEqual(restarted.application.incarnation, saved.request.incarnation)

    await assert.rejects(run(newBin, ["recover", "retry", requestId], candidateEnv, work), (error: Error) => {
      assert.match(error.message, /STORE_INCARNATION_MISMATCH/)
      return true
    })
    assert.ok(await (await RecoveryStore.open(home)).select(requestId, saved.request.incarnation) !== null, "old envelope retained")
    await run(newBin, ["daemon", "stop"], candidateEnv, work)
  } finally {
    await tmux("kill-server").catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
})

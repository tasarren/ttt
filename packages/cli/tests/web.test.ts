import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vitest"

import { Board } from "@ttt/board"

import { actionArgs, createWebApp } from "../src/web.ts"
import { defaultSettings } from "../src/settings.ts"

test("local Webapp pages board reads, counts stamped seats, guards origin/schema and edits JSONC by ETag", async() => {
  const home = await mkdtemp(join(tmpdir(), "ttt-web-"))
  const socket = `ttt-web-${process.pid}`
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).trim()
  const source = "{\n  // human comment\n  \"notifySeconds\": 5\n}\n"
  await writeFile(join(home, "config.jsonc"), source)
  const settings = defaultSettings(home)
  const board = new Board({ sessionRoot: join(settings.boardRoot, "probe"), notifySeconds: 5, lock: settings.lock })
  let host: Awaited<ReturnType<typeof createWebApp>> | undefined
  try {
    for (let index = 0; index < 52; index++) await board.send("main", ["reviewer", "offline"], `body ${index}`, { kind: "message", replyExpected: false, priority: "normal" })
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "probe", "-n", "main", "sh")
    const first = tmux("display-message", "-p", "-t", "probe:main", "#{pane_id}")
    const second = tmux("split-window", "-d", "-t", first, "-P", "-F", "#{pane_id}", "sh")
    tmux("set-option", "-p", "-t", second, "@ttt_agent", "reviewer")
    host = await createWebApp(settings, { socket })
    const state = await host.state(new URL("http://127.0.0.1/boards/probe"))
    assert.deepEqual([state.page.total, state.board?.messages.length], [52, 50])
    assert.equal((await host.state(new URL("http://127.0.0.1/boards/probe?offset=50"))).board?.messages.length, 2)
    const seats = await host.state(new URL("http://127.0.0.1/sessions/probe"))
    assert.deepEqual([seats.unreadCounts[second], seats.unreadCounts[first] ?? 0, seats.board], [52, 0, null])
    assert.equal((await board.unreadCounts()).get("offline"), 52, "observation never changes receipts")
    assert.equal((await host.app.request("http://evil.test/api/state")).status, 403)
    const headers = { Origin: "http://127.0.0.1", "Content-Type": "application/json", "X-TTT-Token": state.token }
    const post = async(path: string, body: unknown, method = "POST"): Promise<number> => (await host!.app.request(`http://127.0.0.1${path}`, { method, headers, body: JSON.stringify(body) })).status
    assert.equal(await post("/api/actions", { action: "close", session: "probe", arbitrary: true }), 400)
    assert.deepEqual(actionArgs({ action: "create-pane", session: "probe", target: "w", command: "printf '$x'" }), ["create", "--pane", "--in", "w", "--", "printf '$x'"])
    const next = source.replace(": 5", ": 6")
    assert.equal(await post("/api/settings", { source: next, etag: state.settings.etag }, "PUT"), 200)
    assert.equal(await readFile(join(home, "config.jsonc"), "utf8"), next)
    assert.equal(await post("/api/settings", { source, etag: state.settings.etag }, "PUT"), 409)
    const { etag } = (await host.state(new URL("http://127.0.0.1/settings"))).settings
    assert.deepEqual((await Promise.all([7, 8].map(async(value) => post("/api/settings", { source: source.replace(": 5", `: ${value}`), etag }, "PUT")))).sort(), [200, 409])
  } finally {
    host?.close()
    try { tmux("kill-server") } catch { /* already gone */ }
    await rm(home, { recursive: true, force: true })
  }
})

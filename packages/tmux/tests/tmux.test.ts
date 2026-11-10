import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { after, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

import { IdentityEvidenceError, Tmux, TmuxError, TmuxFailure, createRunner, parsePaneAddress, resolveAgent } from "../src/index.ts"
import type { LivePane, TmuxOptions } from "../src/index.ts"

const NO_WAIT: TmuxOptions = { inputSettleMs: 0, postPasteMs: 0, enterPresses: 2, postSendMs: 0 }
const execFileAsync = promisify(execFile)

/** Private servers this file started; only these are ever killed. */
const OWNED_SERVERS: string[] = []

async function tmuxRaw(socket: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("tmux", ["-L", socket, ...args])).stdout
}

/** A private server with one session A; its socket name is unique to this process. */
async function startServer(name: string): Promise<{ socket: string; tmux: Tmux }> {
  const socket = `ttt-task18-${process.pid}-${name}`
  OWNED_SERVERS.push(socket)
  await tmuxRaw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
  return { socket, tmux: new Tmux(NO_WAIT, createRunner({ socket })) }
}

after(async() => {
  for (const socket of OWNED_SERVERS) await tmuxRaw(socket, "kill-server").catch(() => undefined)
})

function fakeTmux(replies: Record<string, string> = {}, ancestors: number[] = []): { tmux: Tmux; calls: string[][] } {
  const calls: string[][] = []
  const tmux = new Tmux(NO_WAIT, async(args) => {
    calls.push(args)
    return replies[args[0]!] ?? ""
  }, async() => ancestors)
  return { tmux, calls }
}

test("detectContext trusts PID ancestry over a stale TMUX_PANE", async() => {
  const { tmux, calls } = fakeTmux({ "list-panes": "work\tCODER\t@3\t%7\t0\t4242\t\n" }, [4242, 100])
  assert.deepEqual(await tmux.identity.detect("%9"), {
    session: "work", windowName: "CODER", windowId: "@3", paneId: "%7", via: "pid-walk",
  })
  assert.deepEqual(calls.map((args) => args[0]), ["list-panes"])
})

test("detectContext falls back to the TMUX_PANE hint when ancestry misses", async() => {
  const { tmux, calls } = fakeTmux({ "display-message": "work\tCODER\t@3\t%7\n" })
  assert.deepEqual(await tmux.identity.detect("%7"), {
    session: "work", windowName: "CODER", windowId: "@3", paneId: "%7", via: "pane-env",
  })
  assert.deepEqual(calls[0]!.slice(0, 4), ["display-message", "-p", "-t", "%7"])
})

test("detectContext refuses to guess without ancestry or pane", async() => {
  const { tmux } = fakeTmux({ "list-panes": "work\tCODER\t@3\t%7\t0\t4242\t\n" })
  await assert.rejects(tmux.identity.detect(undefined), /cannot tell which tmux pane/)
})

test("listAllPanes parses live panes and skips malformed rows", async() => {
  const { tmux } = fakeTmux({ "list-panes": "work\tCODER\t@3\t%7\t0\t4242\tCODER\nbroken\nwork\tX\t@4\t%8\t1\tnan\t\n" })
  assert.deepEqual(await tmux.inventory.listAllPanes(), [
    { session: "work", window: "CODER", windowId: "@3", pane: "%7", index: 0, pid: 4242, agent: "CODER" },
  ])
})

test("resolveAgent: a stamp anywhere in the session wins; an unregistered window seats its lowest pane", () => {
  const live: LivePane[] = [
    { session: "s", window: "A", windowId: "@1", pane: "%10", index: 2, pid: 1, agent: "A" },
    { session: "s", window: "A", windowId: "@1", pane: "%11", index: 1, pid: 2, agent: "A-2" },
    { session: "s", window: "B", windowId: "@2", pane: "%13", index: 2, pid: 3, agent: undefined },
    { session: "s", window: "B", windowId: "@2", pane: "%12", index: 1, pid: 4, agent: undefined },
    { session: "s", window: "C", windowId: "@3", pane: "%14", index: 1, pid: 5, agent: "B" },
  ]
  assert.deepEqual(resolveAgent(live, { id: "@1", name: "A" }, "A"), { windowId: "@1", windowName: "A", paneId: "%10", registered: true }, "the stamp wins over a lower index")
  assert.deepEqual(resolveAgent(live, undefined, "A-2"), { windowId: "@1", windowName: "A", paneId: "%11", registered: true }, "a second agent is found by its stamp without a window")
  assert.deepEqual(resolveAgent(live, { id: "@3", name: "C" }, "C"), { windowId: "@3", windowName: "C", paneId: "%14", registered: false }, "one pane stamped otherwise still seats the window's main agent")
  assert.deepEqual(resolveAgent(live, { id: "@2", name: "B" }, "B"), { windowId: "@3", windowName: "C", paneId: "%14", registered: true }, "a stamp in another window beats the window called B")
  assert.equal(resolveAgent(live, undefined, "Z"), undefined, "no stamp and no window")
  assert.equal(resolveAgent([], { id: "@1", name: "A" }, "A"), undefined, "a window without panes seats nobody")
})

test("parsePaneAddress: NAME, NAME.N, %id; anything else is undefined", () => {
  assert.deepEqual(parsePaneAddress("CODER"), { kind: "agent", window: "CODER" })
  assert.deepEqual(parsePaneAddress("CODER.2"), { kind: "index", window: "CODER", index: 2 })
  assert.deepEqual(parsePaneAddress("%14"), { kind: "id", pane: "%14" })
  assert.equal(parsePaneAddress(""), undefined)
  assert.equal(parsePaneAddress("a.b"), undefined)
  assert.equal(parsePaneAddress(".1"), undefined)
})

test("detectContext rejects an incomplete line", async() => {
  const { tmux } = fakeTmux({ "display-message": "work\tCODER\n" })
  await assert.rejects(tmux.identity.detect("%1"), /unexpected tmux context/)
})

test("listWindows parses names and ids, skipping malformed lines", async() => {
  const { tmux } = fakeTmux({ "list-windows": "A\t@1\nB\t@2\nbroken\n\n" })
  assert.deepEqual(await tmux.inventory.listWindows("work"), [{ name: "A", id: "@1" }, { name: "B", id: "@2" }])
  assert.deepEqual(await tmux.windows.find("work", "B"), { name: "B", id: "@2" })
  assert.equal(await tmux.windows.find("work", "Z"), undefined)
})

test("findWindow picks the lowest window id when names collide", async() => {
  const { tmux } = fakeTmux({ "list-windows": "B\t@10\nB\t@2\nB\t@3\nA\t@1\n" })
  assert.deepEqual(await tmux.windows.find("work", "B"), { name: "B", id: "@2" })
})

test("winnersByName keeps the lowest id per window name", async() => {
  const { winnersByName } = await import("../src/index.ts")
  const winners = winnersByName([
    { name: "B", id: "@10" },
    { name: "B", id: "@2" },
    { name: "A", id: "@1" },
  ])
  assert.deepEqual([...winners.entries()], [[
    "B",
    { name: "B", id: "@2" },
  ], [
    "A",
    { name: "A", id: "@1" },
  ]])
})

test("windows.layout reads native legacy geometry and rejects missing or lossy control output", async() => {
  const layout = "d67e,80x24,0,0{40x24,0,0,0,39x24,41,0[39x12,41,0,1,39x11,41,13,2]}"
  const responses = { "display-message": JSON.stringify({ V: 2, L: {} }), "-C": `%begin 1 2 0\n${layout}\n%end 1 2 0\n%exit\n` }
  const { tmux, calls } = fakeTmux(responses)
  assert.equal(await tmux.windows.layout("@1"), layout)
  assert.deepEqual(calls[1], ["-C", "display-message", "-p", "-t", "@1", "#{window_layout}"])
  for (const reply of ["%begin 1 2 0\n%error 1 2 0\nno such window\n%exit\n", "%begin 1 2 0\n%end 1 2 0\n"]) {
    responses["-C"] = reply
    await assert.rejects(tmux.windows.layout("@1"), /no legacy layout/)
  }
  responses["display-message"] = JSON.stringify({ V: 2, L: { z: 0 } })
  await assert.rejects(tmux.windows.layout("@1"), /floating pane/)
})

test("compareWindowIds orders numerically, not lexicographically", async() => {
  const { compareWindowIds } = await import("../src/index.ts")
  assert.ok(compareWindowIds("@2", "@10") < 0)
  assert.ok(compareWindowIds("@10", "@2") > 0)
  assert.equal(compareWindowIds("@2", "@2"), 0)
})

test("sendText waits for seat quiet, then clears, pastes through a private buffer, presses Enter N times, and cleans up", async() => {
  const { tmux, calls } = fakeTmux()
  await tmux.input.sendText("@2", "hello")
  const verbs = calls.map((args) => args[0])
  assert.deepEqual(verbs.slice(0, 9), Array(9).fill("capture-pane"), "one arming sample plus eight steady ones")
  assert.deepEqual(verbs.slice(9), [
    "send-keys", "display-message", "set-buffer", "paste-buffer", "send-keys", "send-keys", "delete-buffer",
  ])
  const buffer = calls[11]![2]
  assert.deepEqual(calls[10], ["display-message", "-p", "-t", "@2", "#{pane_dead}"])
  assert.deepEqual(calls[11]!.slice(3), ["--", "hello"])
  assert.deepEqual(calls[12], ["paste-buffer", "-b", buffer, "-d", "-p", "-t", "@2"])
  assert.deepEqual(calls[13], ["send-keys", "-t", "@2", "Enter"])
})

test("sendText with quiet false skips the gate for urgent delivery", async() => {
  const { tmux, calls } = fakeTmux()
  await tmux.input.sendText("@2", "now", { quiet: false })
  assert.deepEqual(calls.map((args) => args[0]), [
    "send-keys", "display-message", "set-buffer", "paste-buffer", "send-keys", "send-keys", "delete-buffer",
  ])
})

test("type and sendText refuse a dead pane before allocating a buffer or pasting", async() => {
  const { tmux, calls } = fakeTmux({ "display-message": "1\n" })
  await assert.rejects(tmux.input.type("%9", "x"), (error: unknown) => {
    assert.ok(error instanceof TmuxError)
    assert.equal(error.code, TmuxFailure.PaneDead)
    return true
  })
  assert.deepEqual(calls, [["display-message", "-p", "-t", "%9", "#{pane_dead}"]])
  calls.length = 0
  await assert.rejects(tmux.input.sendText("%9", "x", { quiet: false }), (error: unknown) => error instanceof TmuxError && error.code === TmuxFailure.PaneDead)
  assert.deepEqual(calls.map((args) => args[0]), ["send-keys", "display-message"])
})

test("capture asks for the last N lines and joins wrapped lines on request", async() => {
  const { tmux, calls } = fakeTmux({ "capture-pane": "line\n" })
  assert.equal(await tmux.screen.capture("@2", 40, true), "line\n")
  assert.deepEqual(calls[0], ["capture-pane", "-p", "-t", "@2", "-S", "-40", "-J"])
  await tmux.screen.capture("@2", 5, false)
  assert.deepEqual(calls[1], ["capture-pane", "-p", "-t", "@2", "-S", "-5"])
})

test("panes.stamp writes only what differs and clears sibling stamps in the same window", async() => {
  const { tmux, calls } = fakeTmux()
  const live: LivePane[] = [
    { session: "s", window: "A", windowId: "@1", pane: "%1", index: 0, pid: 1, agent: "A" },
    { session: "s", window: "A", windowId: "@1", pane: "%2", index: 1, pid: 2, agent: undefined },
    { session: "s", window: "B", windowId: "@2", pane: "%3", index: 0, pid: 3, agent: "B" },
  ]
  await tmux.panes.stamp("%2", live, { agent: "A", harness: "claude" })
  const writes = calls.map((args) => args.join(" ")).sort()
  assert.deepEqual(writes, [
    "set-option -p -t %1 -u @ttt_agent",
    "set-option -p -t %2 @ttt_agent A",
    "set-option -p -t %2 @ttt_harness claude",
  ], "sibling %1 is cleared, window B is untouched")
  calls.length = 0
  await tmux.panes.stamp("%1", live.map((pane) => pane.pane === "%2" ? { ...pane, agent: "A" } : { ...pane, agent: undefined }), { agent: "A" })
  assert.deepEqual(calls.map((args) => args.join(" ")).sort(), [
    "set-option -p -t %1 @ttt_agent A",
    "set-option -p -t %2 -u @ttt_agent",
  ])
  calls.length = 0
  await tmux.panes.stamp("%1", live, { agent: "A" })
  assert.deepEqual(calls, [], "an already-correct stamp costs nothing")
})

test("waitForQuiet proceeds after enough steady samples", async() => {
  let captures = 0
  const tmux = new Tmux(NO_WAIT, async(args) => {
    if (args[0] === "capture-pane") {
      captures += 1
      return "idle screen"
    }
    return ""
  })
  await tmux.screen.waitForQuiet("%1", { sampleMs: 1, samples: 3 })
  assert.equal(captures, 4, "first sample arms, three steady ones open the gate")
})

test("waitForQuiet restarts the run on change and gives up at the cap", async() => {
  let captures = 0
  const tmux = new Tmux(NO_WAIT, async(args) => {
    if (args[0] === "capture-pane") {
      captures += 1
      return captures === 3 ? "changed" : "idle screen"
    }
    return ""
  })
  await tmux.screen.waitForQuiet("%1", { sampleMs: 1, samples: 3 })
  assert.equal(captures, 7, "arming + two steady, change, re-arm + three steady")
  let spinning = 0
  const busy = new Tmux(NO_WAIT, async(args) => {
    if (args[0] === "capture-pane") {
      spinning += 1
      return `frame ${spinning}`
    }
    return ""
  })
  const started = Date.now()
  await busy.screen.waitForQuiet("%1", { sampleMs: 1, samples: 100, capMs: 30 })
  assert.ok(Date.now() - started < 5_000, "the cap ends the wait")
})

function sessionKey(session: { id: string; created: string }): string {
  return `${session.id}/${session.created}`
}

test("identitySnapshot keeps continuity across a session rename and a case-only rename", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("rename")
  const before = await tmux.inventory.identitySnapshot()
  const original = before.sessions[0]!
  assert.equal(original.name, "A")
  assert.match(before.server.socketPath, /^\//)
  assert.match(before.server.startTime, /^\d+$/)
  await tmuxRaw(socket, "rename-session", "-t", "A", "C")
  const renamed = await tmux.inventory.identitySnapshot()
  assert.deepEqual(renamed.server, before.server)
  assert.equal(sessionKey(renamed.sessions[0]!), sessionKey(original))
  assert.equal(renamed.sessions[0]!.name, "C")
  assert.equal(renamed.panes[0]!.id, before.panes[0]!.id)
  assert.equal(renamed.panes[0]!.windowId, before.panes[0]!.windowId)
  assert.deepEqual(renamed.panes[0]!.memberships.map((membership) => membership.name), ["C"])
  await tmuxRaw(socket, "rename-session", "-t", "C", "c")
  const cased = await tmux.inventory.identitySnapshot()
  assert.deepEqual(cased.server, before.server)
  assert.equal(sessionKey(cased.sessions[0]!), sessionKey(original))
  assert.equal(cased.sessions[0]!.name, "c")
  assert.equal((await tmux.inventory.identifyPane(before.panes[0]!.id)).memberships[0]!.name, "c")
})

test("identitySnapshot leaves both sessions intact when a rename collides", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("collide")
  await tmuxRaw(socket, "new-session", "-d", "-s", "B", "-n", "B", "-x", "80", "-y", "24", "sh")
  const before = await tmux.inventory.identitySnapshot()
  await assert.rejects(tmuxRaw(socket, "rename-session", "-t", "A", "B"), /duplicate session/)
  assert.deepEqual(await tmux.inventory.identitySnapshot(), before)
})

test("identitySnapshot distinguishes a recreated session name from the renamed history", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("recreate")
  const original = await tmux.inventory.identitySnapshot()
  const originalSession = original.sessions[0]!
  const originalPane = original.panes[0]!
  await tmuxRaw(socket, "rename-session", "-t", "A", "C")
  await tmuxRaw(socket, "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
  const recreated = await tmux.inventory.identitySnapshot()
  const history = recreated.sessions.find((session) => session.name === "C")
  const fresh = recreated.sessions.find((session) => session.name === "A")
  if (history === undefined || fresh === undefined) throw new Error("expected the renamed and the recreated session")
  assert.equal(sessionKey(history), sessionKey(originalSession))
  assert.notEqual(fresh.id, originalSession.id)
  assert.deepEqual((await tmux.inventory.identifyPane(originalPane.id)).memberships.map((membership) => membership.name), ["C"])
  assert.equal(recreated.panes.filter((pane) => pane.memberships.some((membership) => membership.id === fresh.id)).length, 1)
})

test("identitySnapshot keeps a reused socket and tmux ids distinct by server generation", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("restart")
  const before = await tmux.inventory.identitySnapshot()
  await tmuxRaw(socket, "kill-server")
  await sleep(100)
  await tmuxRaw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "A", "-x", "80", "-y", "24", "sh")
  const after = await tmux.inventory.identitySnapshot()
  assert.equal(after.server.socketPath, before.server.socketPath, "the socket path is the same endpoint")
  assert.equal(after.server.bootId, before.server.bootId, "the host did not reboot")
  assert.equal(after.sessions[0]!.id, before.sessions[0]!.id, "tmux reuses $0 on a fresh server")
  assert.equal(after.panes[0]!.id, before.panes[0]!.id, "tmux reuses %0 on a fresh server")
  assert.equal(after.panes[0]!.windowId, before.panes[0]!.windowId, "tmux reuses @0 on a fresh server")
  assert.equal(after.panes[0]!.windowName, "A")
  assert.ok(BigInt(after.server.startTime) > BigInt(before.server.startTime), "the new process started later")
  assert.notEqual(`${after.server.pid}:${after.server.startTime}`, `${before.server.pid}:${before.server.startTime}`)
})

test("identifyPane reports a moved pane's new membership and window", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("move")
  await tmuxRaw(socket, "new-window", "-d", "-t", "A:", "-n", "X", "sh")
  await tmuxRaw(socket, "new-session", "-d", "-s", "B", "-n", "B", "-x", "80", "-y", "24", "sh")
  const before = await tmux.inventory.identitySnapshot()
  const moved = before.panes.find((pane) => pane.windowName === "X")
  const target = before.panes.find((pane) => pane.windowName === "B")
  if (moved === undefined || target === undefined) throw new Error("expected the moving and the target pane")
  await tmuxRaw(socket, "join-pane", "-s", moved.id, "-t", target.windowId)
  const verified = await tmux.inventory.identifyPane(moved.id)
  assert.equal(verified.id, moved.id, "the pane object survives the move")
  assert.notEqual(verified.windowId, moved.windowId)
  assert.deepEqual(verified.memberships.map((membership) => membership.name), ["B"])
  assert.deepEqual(moved.memberships.map((membership) => membership.name), ["A"])
})

test("identitySnapshot reports linked memberships and detect refuses the ambiguity", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await startServer("linked")
  await tmuxRaw(socket, "new-session", "-d", "-s", "B", "-n", "B", "-x", "80", "-y", "24", "sh")
  await tmuxRaw(socket, "link-window", "-s", "A:0", "-t", "B:")
  const snapshot = await tmux.inventory.identitySnapshot()
  const linked = snapshot.panes.find((pane) => pane.memberships.length === 2)
  if (linked === undefined) throw new Error("expected the linked pane to report two memberships")
  assert.deepEqual(linked.memberships.map((membership) => membership.name), ["A", "B"])
  const live = await tmux.inventory.listAllPanes()
  const pidOf = (paneId: string): number => {
    const found = live.find((pane) => pane.pane === paneId)?.pid
    if (found === undefined) throw new Error(`pane ${paneId} has no live pid`)
    return found
  }
  const ambiguous = new Tmux(NO_WAIT, createRunner({ socket }), async() => [pidOf(linked.id)])
  await assert.rejects(ambiguous.identity.detect(undefined), /linked into several tmux sessions/)
  const unique = snapshot.panes.find((pane) => pane.memberships.length === 1)
  if (unique === undefined) throw new Error("expected a pane with one membership")
  const clear = new Tmux(NO_WAIT, createRunner({ socket }), async() => [pidOf(unique.id)])
  assert.equal((await clear.identity.detect(undefined)).session, unique.memberships[0]!.name)
})

test("identitySnapshot fails closed on unusable process, socket or tmux evidence", { timeout: 120_000 }, async() => {
  const { tmux } = await startServer("failclosed")
  const snapshot = await tmux.inventory.identitySnapshot()
  const socketPath = snapshot.server.socketPath
  const serverPid = snapshot.server.pid
  const inventoryWith = (reply: (args: string[]) => string) => new Tmux(NO_WAIT, async(args) => reply(args)).inventory
  await assert.rejects(inventoryWith(() => `${socketPath}\t99999999\n`).identitySnapshot(), (error: unknown) => {
    return error instanceof IdentityEvidenceError && /cannot read \/proc\/99999999\/stat/.test(error.message)
  })
  await assert.rejects(inventoryWith(() => `${process.execPath}\t${serverPid}\n`).identitySnapshot(), /is not a Unix socket/)
  await assert.rejects(inventoryWith(() => "garbage\n").identitySnapshot(), /unexpected tmux server evidence/)
  await assert.rejects(
    inventoryWith((args) => args[0] === "display-message" ? `${socketPath}\t${serverPid}\n` : "broken\n").identitySnapshot(),
    /unexpected tmux session evidence/,
  )
})

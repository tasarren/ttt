import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"
import {
  CheckState, ControlClient, IdentityEvidenceError, OptionScope, SetupMode, SplitDirection, Tmux, TmuxError, TmuxFailure, UserOption, WaitOutcome,
  classifyFailure, controlBytes, createRunner, parsePaneAddress, parseVersion, previousKey, resolveAgent, versionAtLeast,
} from "../src/index.ts"
import type { LivePane, SetupProfile, TmuxOptions } from "../src/index.ts"

const FAST: TmuxOptions = { inputSettleMs: 0, postPasteMs: 50, enterPresses: 1, postSendMs: 50 }
const run = promisify(execFile)
const owned: string[] = []
const raw = async(socket: string, ...args: string[]): Promise<string> => (await run("tmux", ["-L", socket, ...args])).stdout
const boot = (socket: string, name = "A"): Promise<string> => raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", name, "-n", "main", "-x", "160", "-y", "40", "sh")
async function server(name: string): Promise<{ socket: string; tmux: Tmux }> {
  const socket = `ttt-tmux-${process.pid}-${name}`
  owned.push(socket)
  await boot(socket)
  return { socket, tmux: new Tmux(FAST, createRunner({ socket })) }
}
const failsWith = (code: TmuxFailure) => (error: unknown): boolean => error instanceof TmuxError && error.code === code
afterAll(async() => { for (const socket of owned) await raw(socket, "kill-server").catch(() => undefined) })

test("pure parsers: failure classes, versions, pane addresses and agent seats", async() => {
  for (const [stderr, code] of [["no server running on /x", TmuxFailure.NoServer], ["can't find session: x", TmuxFailure.NoSession], ["can't find pane: %9", TmuxFailure.NoTarget],
    ["target pane has exited", TmuxFailure.PaneDead], ["invalid option: x", TmuxFailure.BadOption], ["no current client", TmuxFailure.NoClient], ["new", TmuxFailure.Unknown]] as const) {
    assert.equal(classifyFailure(stderr), code, stderr)
  }
  assert.deepEqual([parseVersion("tmux 3.7c"), parseVersion("tmux next-3.8"), parseVersion("tmux master")], [[3, 7], [3, 8], undefined])
  assert.ok(versionAtLeast([4, 0], [3, 9]) && !versionAtLeast([3, 1], [3, 2]))
  assert.deepEqual([parsePaneAddress("C"), parsePaneAddress("C.2"), parsePaneAddress("%4"), parsePaneAddress("a.b")], [{ kind: "agent", window: "C" }, { kind: "index", window: "C", index: 2 }, { kind: "id", pane: "%4" }, undefined])
  const pane = (window: string, id: string, index: number, agent?: string): LivePane => ({ session: "s", window, windowId: `@${window}`, pane: id, index, pid: 1, agent })
  const live = [pane("A", "%10", 2, "A"), pane("A", "%11", 1, "A-2"), pane("B", "%13", 2), pane("B", "%12", 1), pane("C", "%14", 1, "B")]
  assert.equal(resolveAgent(live, { id: "@A", name: "A" }, "A")?.paneId, "%10", "a stamp beats a lower index")
  assert.deepEqual(resolveAgent(live, { id: "@B", name: "B" }, "B"), { windowId: "@C", windowName: "C", paneId: "%14", registered: true })
  assert.equal(resolveAgent(live, undefined, "Z"), undefined)
  await assert.rejects(createRunner({ socket: `ttt-none-${process.pid}` })(["list-windows"]), failsWith(TmuxFailure.NoServer))
})

test("detectContext trusts PID ancestry, falls back to TMUX_PANE and refuses to guess", async() => {
  const fake = (replies: Record<string, string>, ancestors: number[]) => new Tmux(FAST, async(args) => replies[args[0]!] ?? "", async() => ancestors).identity
  const row = "work\tCODER\t@3\t%7\t0\t4242\t\n"
  assert.equal((await fake({ "list-panes": row }, [4242, 1]).detect("%9")).via, "pid-walk")
  assert.deepEqual(await fake({ "display-message": "work\tCODER\t@3\t%7\n" }, []).detect("%7"), { session: "work", windowName: "CODER", windowId: "@3", paneId: "%7", via: "pane-env" })
  await assert.rejects(fake({ "list-panes": row }, []).detect(undefined), /cannot tell which tmux pane/)
})

test("private server: inventory, windows, panes, paste, capture, options, hooks, setup and failures", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await server("e2e")
  await tmux.requireVersion()
  await assert.rejects(tmux.requireVersion([99, 0]), /too old/)
  assert.deepEqual((await tmux.inventory.listSessions()).map((session) => session.name), ["A"])
  assert.deepEqual([await tmux.inventory.hasSession("A"), await tmux.inventory.hasSession("nope")], [true, false])
  const { windowId, paneId } = await tmux.windows.open({ session: "A", name: "B", command: "sh" })
  assert.deepEqual(await tmux.windows.find("A", "B"), { name: "B", id: windowId })
  assert.equal((await raw(socket, "display-message", "-p", "-t", "A", "#{window_name}")).trim(), "main", "open stays detached")
  const live = (await tmux.inventory.listAllPanes()).find((pane) => pane.pane === paneId)
  assert.equal(live?.pid, Number((await raw(socket, "display-message", "-p", "-t", paneId, "#{pane_pid}")).trim()))
  const split = await tmux.panes.split({ target: windowId, direction: SplitDirection.Horizontal, sizePercent: 30, command: "sh" })
  const width = Number((await raw(socket, "display-message", "-p", "-t", split, "#{pane_width}")).trim())
  assert.ok(width > 40 && width < 60, `30% of 160 columns, got ${width}`)
  const layout = await tmux.windows.layout(windowId)
  await raw(socket, "select-layout", "-t", windowId, "even-vertical")
  await tmux.windows.applyLayout(windowId, layout)
  assert.equal(await tmux.windows.layout(windowId), layout, "layout round-trips")
  await tmux.panes.kill(split)
  assert.equal((await tmux.inventory.tree("A")).windows[1]!.panes.length, 1)
  await tmux.input.sendText(windowId, "echo split-ok")
  assert.equal((await tmux.screen.waitFor({ target: windowId, pattern: /^split-ok[ \t]*$/, timeoutMs: 5_000, pollMs: 50 })).outcome, WaitOutcome.Matched)
  assert.match(await tmux.screen.capture(windowId, 20, true), /echo split-ok/)
  assert.equal((await tmux.screen.waitFor({ target: windowId, pattern: /never/, timeoutMs: 100, pollMs: 50 })).outcome, WaitOutcome.TimedOut)
  const reader = "process.stdin.setRawMode(true);let b=Buffer.alloc(0);process.stdin.on(\"data\",(c)=>{b=Buffer.concat([b,c]);process.stdout.write(\"\\r\\nreceived:\"+b.toString(\"hex\")+\"\\r\\n\")});process.stdout.write(\"\\x1b[?2004hready\\r\\n\")"
  const paste = await tmux.windows.open({ session: "A", name: "PASTE", command: `"${process.execPath}" -e '${reader}'` })
  assert.equal((await tmux.screen.waitFor({ target: paste.paneId, pattern: /^ready/, timeoutMs: 5_000, pollMs: 50 })).outcome, WaitOutcome.Matched)
  const text = "Let's go!!\n\nKeep \"quotes\" and `ticks`."
  await tmux.input.sendText(paste.paneId, text, { quiet: false })
  const expected = Buffer.from(`\x15\x1b[200~${text.replaceAll("\n", "\r")}\x1b[201~\r`).toString("hex")
  assert.equal((await tmux.screen.waitFor({ target: paste.paneId, pattern: new RegExp(`received:${expected}`), timeoutMs: 5_000, pollMs: 50 })).outcome, WaitOutcome.Matched, "bracketed paste, then Enter")
  assert.equal((await raw(socket, "list-buffers")).trim(), "", "private buffers are deleted")
  await tmux.windows.close(paste.windowId)
  const rename = { scope: OptionScope.Window, target: windowId, key: "allow-rename" } as const
  await tmux.options.pin(rename, "off")
  await tmux.options.pin(rename, "on")
  assert.equal((await raw(socket, "show-options", "-w", "-v", "-t", windowId, previousKey("allow-rename"))).trim(), "<unset>", "the first original is kept")
  assert.deepEqual([await tmux.options.restore(rename), await tmux.options.get(rename), await tmux.options.restore(rename)], [true, undefined, false])
  const agent = { scope: OptionScope.Pane, target: paneId, key: UserOption.Agent } as const
  await tmux.options.set(agent, "B")
  assert.equal(await tmux.options.get(agent), "B")
  await tmux.options.unset(agent)
  assert.equal(await tmux.options.get(agent), undefined)
  await tmux.hooks.set("A", "after-new-window", "display-message hooked")
  assert.deepEqual(await tmux.hooks.list("A"), [{ name: "after-new-window", command: "display-message hooked" }])
  assert.equal((await raw(socket, "show-hooks", "-g")).includes("hooked"), false, "never global")
  await tmux.hooks.unset("A", "after-new-window")
  assert.deepEqual(await tmux.hooks.failures("x"), [], "detached server: no client log")
  const escape = (await raw(socket, "show-options", "-s", "-v", "escape-time")).trim()
  const profile: SetupProfile = { name: "t", options: [
    { scope: OptionScope.Window, key: "allow-rename", value: "on", mode: SetupMode.Pin, why: "identity" },
    { scope: OptionScope.Session, key: "base-index", value: "0", mode: SetupMode.Pin, why: "already ok" },
    { scope: OptionScope.Server, key: "escape-time", value: String(Number(escape) + 5), mode: SetupMode.PinLowerOnly, why: "never raise" },
    { scope: OptionScope.Session, key: "aggressive-resize", value: "on", mode: SetupMode.Assert, why: "assert only" },
  ] }
  assert.equal((await tmux.setup.check("A", profile)).hookInstalled, false)
  const states = (await tmux.setup.apply("A", profile, "display-message n")).checks.map((check) => `${check.key}=${check.state}`)
  assert.deepEqual(states, ["allow-rename=pinned", "allow-rename=pinned", "base-index=ok", "escape-time=ok", "aggressive-resize=off"])
  assert.equal((await tmux.setup.apply("A", profile, "display-message n")).checks.filter((check) => check.state === CheckState.Pinned).length, 0, "idempotent")
  assert.equal((await tmux.setup.check("A", profile)).hookInstalled, true)
  assert.equal(await tmux.setup.revert("A", profile), 2)
  assert.deepEqual([await tmux.options.get({ scope: OptionScope.Window, target: windowId, key: "allow-rename" }), await tmux.options.get({ scope: OptionScope.Session, target: "A", key: UserOption.Setup })], [undefined, undefined])
  assert.deepEqual(await tmux.hooks.list("A"), [])
  await assert.rejects(tmux.windows.close("@999"), failsWith(TmuxFailure.NoTarget))
  await tmux.options.set({ scope: OptionScope.Window, target: paneId, key: "remain-on-exit" }, "on")
  await raw(socket, "send-keys", "-t", paneId, "exit", "Enter")
  await sleep(300)
  assert.equal(await tmux.panes.isDead(paneId), true)
  await assert.rejects(tmux.input.sendText(paneId, "x", { quiet: false }), failsWith(TmuxFailure.PaneDead))
  await tmux.panes.respawn(paneId, "sh")
  assert.equal(await tmux.panes.isDead(paneId), false)
  await assert.rejects(tmux.screen.popup({ session: "A", command: "true" }), failsWith(TmuxFailure.NoClient))
})

test("control mode keeps pane IDs and streams only shown panes", { timeout: 30_000 }, async() => {
  const { socket } = await server("control")
  await raw(socket, "split-window", "-d", "-t", "A:main", "sh")
  await raw(socket, "new-window", "-t", "A", "-n", "hidden", "sh")
  const [shown, sibling] = (await raw(socket, "list-panes", "-t", "A:main", "-F", "#{pane_id}")).trim().split("\n") as [string, string]
  const hidden = (await raw(socket, "display-message", "-p", "-t", "A:hidden", "#{pane_id}")).trim()
  const control = new ControlClient("A", { socket })
  try {
    assert.deepEqual((await control.command(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n").sort(), [shown, sibling, hidden].sort())
    const output = new Map<string, string>()
    control.onOutput((pane, bytes) => { output.set(pane, (output.get(pane) ?? "") + bytes.toString("utf8")) })
    await control.show([shown, sibling])
    for (const pane of [shown, sibling, hidden]) await raw(socket, "send-keys", "-t", pane, `printf M_${pane.slice(1)}_é`, "Enter")
    const seen = (pane: string): boolean => output.get(pane)?.includes(`M_${pane.slice(1)}_é`) ?? false
    for (let deadline = Date.now() + 3000; !(seen(shown) && seen(sibling)) && Date.now() < deadline;) await sleep(20)
    await sleep(100)
    assert.deepEqual([seen(shown), seen(sibling), seen(hidden)], [true, true, false])
    assert.equal(controlBytes("\\033[31mred\\015\\012\\134").toString(), "\x1b[31mred\r\n\\")
    await assert.rejects(control.command(["not-a-command"]), /unknown command|parse/)
  } finally { control.close() }
})

test("identitySnapshot: rename/case continuity, collision, recreated name, linked refusal", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await server("identity")
  const key = (session?: { id: string; created: string }): string => `${session?.id}/${session?.created}`
  const before = await tmux.inventory.identitySnapshot()
  const [session, pane] = [before.sessions[0]!, before.panes[0]!]
  assert.match(before.server.socketPath, /^\//)
  await raw(socket, "rename-session", "-t", "A", "C")
  await raw(socket, "rename-session", "-t", "C", "c")
  const renamed = await tmux.inventory.identitySnapshot()
  assert.deepEqual([renamed.server, key(renamed.sessions[0]), renamed.panes[0]!.id], [before.server, key(session), pane.id])
  assert.deepEqual((await tmux.inventory.identifyPane(pane.id)).pane.memberships.map((membership) => membership.name), ["c"])
  await boot(socket, "B")
  const pair = await tmux.inventory.identitySnapshot()
  await assert.rejects(raw(socket, "rename-session", "-t", "c", "B"), /duplicate session/)
  assert.deepEqual(await tmux.inventory.identitySnapshot(), pair, "a collision changes nothing")
  await boot(socket, "A")
  const fresh = (await tmux.inventory.identitySnapshot()).sessions.find((candidate) => candidate.name === "A")
  assert.notEqual(fresh?.id, session.id, "a recreated name is a new session")
  assert.equal(key((await tmux.inventory.identitySnapshot()).sessions.find((candidate) => candidate.name === "c")), key(session))
  await raw(socket, "link-window", "-s", "c:0", "-t", "B:")
  const linked = (await tmux.inventory.identitySnapshot()).panes.find((candidate) => candidate.id === pane.id)
  assert.deepEqual(linked?.memberships.map((membership) => membership.name).sort(), ["B", "c"])
  const pid = (await tmux.inventory.listAllPanes()).find((candidate) => candidate.pane === pane.id)!.pid
  await assert.rejects(new Tmux(FAST, createRunner({ socket }), async() => [pid]).identity.detect(undefined), /linked into several tmux sessions/)
})

test("identitySnapshot: server generation separates a reused socket and fails closed on bad evidence", { timeout: 120_000 }, async() => {
  const { socket, tmux } = await server("generation")
  const before = await tmux.inventory.identitySnapshot()
  await raw(socket, "kill-server")
  await sleep(100)
  await boot(socket)
  const after = await tmux.inventory.identitySnapshot()
  assert.deepEqual([after.server.socketPath, after.server.bootId, after.sessions[0]!.id, after.panes[0]!.id], [before.server.socketPath, before.server.bootId, before.sessions[0]!.id, before.panes[0]!.id], "tmux reuses ids")
  assert.ok(BigInt(after.server.startTime) > BigInt(before.server.startTime), "but the generation differs")
  const { socketPath, pid } = after.server
  const inventory = (reply: (args: string[]) => string) => new Tmux(FAST, async(args) => reply(args)).inventory
  await assert.rejects(inventory(() => `${socketPath}\t99999999\n`).identitySnapshot(), (error) => error instanceof IdentityEvidenceError && /\/proc\/99999999\/stat/.test(error.message))
  await assert.rejects(inventory(() => `${process.execPath}\t${pid}\n`).identitySnapshot(), /is not a Unix socket/)
  await assert.rejects(inventory(() => "garbage\n").identitySnapshot(), /unexpected tmux server evidence/)
  await assert.rejects(inventory((args) => args[0] === "display-message" ? `${socketPath}\t${pid}\n` : "broken\n").identitySnapshot(), /unexpected tmux session evidence/)
})

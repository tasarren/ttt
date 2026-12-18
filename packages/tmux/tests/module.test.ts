import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { CliError, runCommand } from "@ttt/core"
import type { CallerEnv, CliEventMap, CommandContext, DeliveryAttempt, DeliveryHandlerContext, RuntimeSettings } from "@ttt/core"
import { EventBus } from "@ttt/events"
import { afterAll, test } from "vitest"
import { OptionScope, Tmux, UserOption, createRunner, createTmuxModule, disabledTmuxCommand } from "../src/index.ts"

const FAST = { inputSettleMs: 0, postPasteMs: 50, enterPresses: 1, postSendMs: 50 }
const run = promisify(execFile)
const socket = `ttt-module-${process.pid}`
const raw = async(...args: string[]): Promise<string> => (await run("tmux", ["-L", socket, ...args])).stdout
afterAll(async() => { await raw("kill-server").catch(() => undefined) })

const settings = (enabled: boolean | "auto"): RuntimeSettings => ({ tmux: { ...FAST, enabled, badges: true } }) as RuntimeSettings
const env = (path: string, currentPane?: string): CallerEnv => ({ path, currentPane } as CallerEnv)

test("ACC-80: disabled or tmux-less module never runs tmux; enabled outside tmux skips pane work", async() => {
  const bin = await mkdtemp(join(tmpdir(), "ttt-fake-tmux-"))
  const log = join(bin, "calls")
  await writeFile(log, "")
  await writeFile(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\nexit 1\n`)
  await chmod(join(bin, "tmux"), 0o755)
  const empty = await mkdtemp(join(tmpdir(), "ttt-no-tmux-"))
  const mod = createTmuxModule({ tmux: FAST })
  assert.equal(await mod.isEnabled!(settings(false), env(bin)), false)
  assert.equal(await mod.isEnabled!(settings("auto"), env(empty)), false)
  assert.equal(await mod.isEnabled!(settings("auto")), false, "no caller PATH: disabled")
  assert.equal(await mod.isEnabled!(settings("auto"), env(bin)), true)
  assert.equal(await mod.isEnabled!(settings(true), env(empty)), true)
  await assert.rejects(runCommand(disabledTmuxCommand.build(async() => undefined), ["tree"]), (error) => error instanceof CliError && error.exitCode === 2 && /tmux is disabled/.test(error.message))

  // Enabled, outside tmux: no TMUX_PANE, no pane in the events. Subscribers settle without error or tmux call.
  const errors: unknown[] = []
  const bus = new EventBus<CliEventMap>({ onError: (error) => errors.push(error) })
  const ctx = { settings: { ...settings(true), currentPane: undefined } } as unknown as CommandContext
  mod.registerCliSubscribers!(bus, ctx)
  bus.emit("cli.chat.shown", { label: "opencode | A" })
  bus.emit("cli.read.gui", { paneId: "", session: "S" })
  bus.emit("cli.seat.claimed", { paneId: "", teammate: "A" })
  bus.emit("cli.command.finished", { command: "read", argv: [], mutating: false, session: "S" })
  await bus.flush()
  assert.deepEqual(errors, [])
  assert.equal(await mod.callerResolver!(env(empty), ctx), null)
  assert.equal(await readFile(log, "utf8"), "", "no tmux subprocess")
})

test("pane delivery, GUI drop, closed-seat release and probe on a private server", { timeout: 60_000 }, async() => {
  await raw("-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "main", "-x", "160", "-y", "40", "dd of=/dev/null status=none")
  const tmux = new Tmux(FAST, createRunner({ socket }))
  const { paneId } = await tmux.windows.open({ session: "A", name: "B", command: "dd of=/dev/null status=none" })
  const evidence = await tmux.identity.evidence(paneId)
  const descriptor = JSON.stringify({ server: evidence.server, session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane })
  const attempt: DeliveryAttempt = { token: "t", bindingId: "chat", paneBindingId: "pane", descriptor, wake: null, recipientId: "r", recipient: "B",
    urgent: true, refs: ["T1.1"], senders: [{ name: "A", count: 1 }], unreadTotal: 1 }
  const calls: string[] = []
  const ctx: DeliveryHandlerContext = {
    recheck: async() => ({ refs: ["T1.1"], senders: [{ name: "A", count: 1 }], unreadTotal: 1, urgent: true, wake: null, messages: [] }),
    finish: async(input) => { calls.push(`finish ${input.rest} ${input.accepted.join(",")}`); return { op: "finish", completed: input.accepted.length, retried: 0, dropped: 0 } },
    release: async(kind) => { calls.push(`release ${kind}`); return { op: "release", released: 1 } },
  }
  const mod = createTmuxModule({ tmux: FAST })
  const deliver = mod.deliveryHandlers!.pane!
  await deliver(attempt, ctx)
  assert.match(await raw("capture-pane", "-p", "-t", paneId), /ttt: URGENT from A\(1\) \[T1\.1\]/)
  await tmux.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }, "1")
  await deliver(attempt, ctx)
  assert.equal(await mod.seatProbe!({ kind: "tmux", descriptor }), false)
  await tmux.panes.kill(paneId)
  assert.equal(await mod.seatProbe!({ kind: "tmux", descriptor }), true)
  assert.equal(await mod.seatProbe!({ kind: "antigravity", descriptor: "chat" }), false)
  await deliver(attempt, ctx)
  assert.deepEqual(calls, ["finish drop T1.1", "finish drop ", "release tmux", "finish retry "])
})

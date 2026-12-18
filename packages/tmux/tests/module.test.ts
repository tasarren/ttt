import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { runCommand } from "@ttt/cli-kit"
import { CliError, CliEvent, RuntimeBindingKind } from "@ttt/core"
import type {
  CallerEnv,
  CliEventMap,
  CommandContext,
  DeliveryAttempt,
  DeliveryHandlerContext,
  RuntimeSettings,
  Settings,
} from "@ttt/core"
import { EventBus } from "@ttt/events"
import { afterAll, test } from "vitest"
import {
  DEFAULT_TMUX_CONFIG,
  LayoutCodec,
  OptionScope,
  Tmux,
  TmuxCliSubscribers,
  UserOption,
  createRunner,
  createTmuxModule,
  disabledTmuxCommand,
  parseTmuxConfig,
} from "../src/index.ts"
import { quiet } from "../src/commands/quiet.ts"
import type { TmuxVerbContext } from "../src/commands/tmux-context.ts"

const FAST = { inputSettleMs: 0, postPasteMs: 50, enterPresses: 1, postSendMs: 50 }
const run = promisify(execFile)
const socket = `ttt-module-${process.pid}`
const raw = async(...args: string[]): Promise<string> => (await run("tmux", ["-L", socket, ...args])).stdout
afterAll(async() => { await raw("kill-server").catch(() => undefined) })

const makeSettings = (enabled: boolean | "auto"): RuntimeSettings => ({ tmux: { ...FAST, enabled, badges: true } }) as RuntimeSettings
const makeEnv = (path: string, currentPane?: string): CallerEnv => ({ path, currentPane } as CallerEnv)
const makeActor = (session: string, teammate: string) => ({
  sessionId: "00000000-0000-4000-8000-000000000001",
  session,
  teammateId: "00000000-0000-4000-8000-000000000002",
  teammate,
})

test("ACC-80: disabled or tmux-less module never runs tmux; enabled outside tmux skips pane work", async() => {
  const bin = await mkdtemp(join(tmpdir(), "ttt-fake-tmux-"))
  const log = join(bin, "calls")
  await writeFile(log, "")
  await writeFile(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\nexit 1\n`)
  await chmod(join(bin, "tmux"), 0o755)
  const empty = await mkdtemp(join(tmpdir(), "ttt-no-tmux-"))
  const mod = createTmuxModule({ tmux: FAST })
  assert.equal(await mod.isEnabled!(makeSettings(false), makeEnv(bin)), false)
  assert.equal(await mod.isEnabled!(makeSettings("auto"), makeEnv(empty)), false)
  assert.equal(await mod.isEnabled!(makeSettings("auto")), false, "no caller PATH: disabled")
  assert.equal(await mod.isEnabled!(makeSettings("auto"), makeEnv(bin)), true)
  assert.equal(await mod.isEnabled!(makeSettings(true), makeEnv(empty)), true)
  await assert.rejects(
    runCommand(disabledTmuxCommand.build(async() => undefined), ["tree"]),
    (error) => error instanceof CliError && error.exitCode === 2 && /tmux is disabled/.test(error.message),
  )

  const errors: unknown[] = []
  const bus = new EventBus<CliEventMap>({ onError: (error) => errors.push(error) })
  const ctx = { settings: { ...makeSettings(true), currentPane: undefined } } as unknown as CommandContext
  mod.registerCliSubscribers!(bus, ctx)
  bus.emit(CliEvent.ChatJoined, {
    actor: makeActor("S", "A"),
    bindingId: "b1",
    kind: RuntimeBindingKind.Claude,
    chat: "c1",
    route: null,
    replace: true,
    replacedBindings: [],
    changed: true,
  })
  bus.emit(CliEvent.ChatTitled, { kind: RuntimeBindingKind.OpenCode, teammate: "A", title: "work" })
  bus.emit(CliEvent.TeammateRenamed, { actor: makeActor("S", "B"), previousName: "A" })
  bus.emit(CliEvent.CommandFinished, { command: "read", mutating: false, session: "S" })
  await bus.flush()
  assert.deepEqual(errors, [])
  assert.equal(await mod.callerResolver!(makeEnv(empty), ctx), null)
  assert.equal(await readFile(log, "utf8"), "", "no tmux subprocess")
})

test("configParsers.tmux validates defaults, modes, and strict JSON-serializable output", () => {
  const defaults = parseTmuxConfig(undefined, "config.json")
  assert.deepEqual(defaults, DEFAULT_TMUX_CONFIG)
  assert.deepEqual(JSON.parse(JSON.stringify(defaults)), defaults)

  const parsed = parseTmuxConfig({ enabled: false, inputSettleMs: 100, badges: false }, "config.json")
  assert.deepEqual(parsed, { ...DEFAULT_TMUX_CONFIG, enabled: false, inputSettleMs: 100, badges: false })

  assert.throws(() => parseTmuxConfig({ enabled: "maybe" }, "config.json"), /tmux\.enabled/)
  assert.throws(() => parseTmuxConfig({ unknown: 1 }, "config.json"), /unknown setting "tmux\.unknown"/)
  assert.throws(() => parseTmuxConfig({ inputSettleMs: -1 }, "config.json"), /tmux\.inputSettleMs/)
})

test("LayoutCodec parses, records, and serializes valid layouts", () => {
  const codec = new LayoutCodec()
  const source = JSON.stringify({
    version: 1,
    session: "demo",
    windows: [{ name: "Lead" }],
  })
  const parsed = codec.parse(source, "demo.jsonc")
  assert.equal(parsed.version, 1)
  assert.equal(parsed.profile, "agents")
  assert.equal(parsed.windows[0]?.name, "Lead")
  const record = codec.toRecord(source, "demo.jsonc")
  assert.equal(record.sourceSession, "demo")
  const roundTrip = codec.parse(codec.serialize(parsed), "out.jsonc")
  assert.deepEqual(roundTrip, parsed)
})

test("BindingProvider, TmuxCliSubscribers race-free labeling, quiet verb, and badges on a private server", { timeout: 60_000 }, async() => {
  await raw("-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "main", "-x", "160", "-y", "40", "dd of=/dev/null status=none")
  const tmux = new Tmux(FAST, createRunner({ socket }))
  const { paneId } = await tmux.windows.open({ session: "A", name: "B", command: "dd of=/dev/null status=none" })
  const evidence = await tmux.identity.evidence(paneId)
  const descriptor = JSON.stringify({
    server: evidence.server,
    session: { id: evidence.session.id, created: evidence.session.created },
    pane: evidence.pane,
  })
  const attempt: DeliveryAttempt = {
    token: "t",
    bindingId: "chat",
    paneBindingId: "pane",
    descriptor,
    wake: null,
    recipientId: "r",
    recipient: "B",
    urgent: true,
    refs: ["T1.1"],
    senders: [{ name: "A", count: 1 }],
    unreadTotal: 1,
  }
  const calls: string[] = []
  const deliveryCtx: DeliveryHandlerContext = {
    recheck: async() => ({ refs: ["T1.1"], senders: [{ name: "A", count: 1 }], unreadTotal: 1, urgent: true, wake: null, messages: [] }),
    finish: async(input) => {
      calls.push(`finish ${input.rest} ${input.accepted.join(",")}`)
      return { op: "finish", completed: input.accepted.length, retried: 0, dropped: 0 }
    },
    release: async(kind) => {
      calls.push(`release ${kind}`)
      return { op: "release", released: 1 }
    },
  }
  const mod = createTmuxModule({ tmux: FAST })
  const provider = mod.bindingProviders![0]!
  assert.equal(provider.kind, RuntimeBindingKind.Tmux)
  assert.equal(provider.priority, 2)
  assert.equal(provider.isScratchTarget!("W-1"), true)
  assert.equal(provider.isScratchTarget!("Lead"), false)
  assert.equal(await provider.describe!(descriptor, { session: "A", settings: { tmux: FAST } } as unknown as CommandContext), "B")

  // TmuxCliSubscribers: ChatJoined stamps ONLY (no label), ChatTitled is single label owner & checks ownership.
  const bus = new EventBus<CliEventMap>()
  const subscribers = new TmuxCliSubscribers(tmux, makeEnv("", paneId), { timing: FAST, badges: true })
  subscribers.register(bus)

  bus.emit(CliEvent.ChatJoined, {
    actor: makeActor("A", "Senior"),
    bindingId: "b1",
    kind: RuntimeBindingKind.Claude,
    chat: "c1",
    route: null,
    replace: true,
    replacedBindings: [],
    changed: true,
  })
  await bus.flush()
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Agent }), "Senior")
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Label }), undefined)

  // Wrong teammate cannot overwrite label.
  bus.emit(CliEvent.ChatTitled, { kind: RuntimeBindingKind.OpenCode, teammate: "Other", title: "nope" })
  await bus.flush()
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Label }), undefined)

  // Matching teammate labels the pane cleanly.
  bus.emit(CliEvent.ChatTitled, { kind: RuntimeBindingKind.OpenCode, teammate: "Senior", title: "Senior-181226_2100-fix labels" })
  await bus.flush()
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Label }), "opencode | Senior @ fix labels")

  // TeammateRenamed updates @ttt_agent when matching previousName.
  bus.emit(CliEvent.TeammateRenamed, { actor: makeActor("A", "Senior3"), previousName: "Senior" })
  await bus.flush()
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Agent }), "Senior3")

  // quiet verb sets and clears @ttt_gui.
  const verbCtx = {
    tmux,
    self: { paneId, session: "A", windowName: "B", via: "env" },
    settings: makeSettings(true) as Settings,
    session: "A",
  } as unknown as TmuxVerbContext
  await quiet(verbCtx, {})
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }), "1")
  await quiet(verbCtx, { off: true })
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }), undefined)

  // TeammateLeft unsets @ttt_agent on released tmux binding.
  bus.emit(CliEvent.TeammateLeft, {
    actor: makeActor("A", "Senior3"),
    releasedBindings: [{ kind: RuntimeBindingKind.Tmux, descriptor, socket: evidence.server.socketPath }],
    handoff: null,
  })
  await bus.flush()
  assert.equal(await tmux.options.get({ scope: OptionScope.Pane, target: paneId, key: UserOption.Agent }), undefined)

  // SessionRenamed renames the bound tmux session on its socket.
  bus.emit(CliEvent.SessionRenamed, {
    session: { id: "s1", name: "ARenamed" },
    previousName: "A",
    bindings: [{ kind: RuntimeBindingKind.Tmux, name: "A", socket: evidence.server.socketPath }],
  })
  await bus.flush()
  assert.equal(await tmux.inventory.hasSession("ARenamed"), true)

  // Delivery, GUI drop, isGone probe, and closed-seat release.
  await provider.deliver!(attempt, deliveryCtx)
  assert.match(await raw("capture-pane", "-p", "-t", paneId), /ttt: URGENT from A\(1\) \[T1\.1\]/)
  await tmux.options.set({ scope: OptionScope.Pane, target: paneId, key: UserOption.Gui }, "1")
  await provider.deliver!(attempt, deliveryCtx)
  assert.equal(await provider.isGone!({ kind: "tmux", descriptor }), false)
  await tmux.panes.kill(paneId)
  assert.equal(await provider.isGone!({ kind: "tmux", descriptor }), true)
  assert.equal(await provider.isGone!({ kind: "antigravity", descriptor: "chat" }), false)
  await provider.deliver!(attempt, deliveryCtx)
  assert.deepEqual(calls, ["finish drop T1.1", "finish drop ", "release tmux", "finish retry "])
})

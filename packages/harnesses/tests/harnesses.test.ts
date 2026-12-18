import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Writable } from "node:stream"

import { afterEach, describe, expect, test } from "vitest"

import { CliEvent, ModuleRegistry } from "@ttt/core"
import type { CliEventMap, CommandContext, Settings } from "@ttt/core"
import { EventBus } from "@ttt/events"

import {
  HarnessRegistry,
  HookRunner,
  chatTitle,
  compileSerializedPattern,
  createHarnessesModule,
  parseHarnesses,
  parseHarnessesJson,
  shippedHarnesses,
} from "../src/index.ts"

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(process.cwd(), "tmp", `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function makeSettings(home: string, overrides: Partial<Settings> = {}): Settings {
  return {
    home,
    currentPane: undefined,
    path: undefined,
    chats: [],
    routeHomes: {
      opencodeState: join(home, "opencode"),
      codexHome: join(home, "codex"),
      antigravityHome: join(home, "antigravity"),
    },
    antigravityServer: null,
    readMax: 100,
    staleMinutes: 30,
    wait: { seconds: 120, maxSeconds: 300, maxIdle: 3 },
    capture: { lines: 200, maxLines: 2000 },
    tmux: {
      enabled: "auto",
      badges: true,
      inputSettleMs: 50,
      postPasteMs: 100,
      enterPresses: 1,
      postSendMs: 50,
    },
    harnesses: shippedHarnesses(),
    wake: { enabled: true, warnSeconds: 60 },
    ...overrides,
  }
}

function makeContext(settings: Settings, bus: EventBus<CliEventMap>, connect = async(): Promise<void> => {}): CommandContext {
  const sink = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  return {
    settings,
    snapshot: null,
    binPath: "ttt",
    session: "work",
    senderName: "Senior2",
    actor: null,
    claim: null,
    claimed: false,
    client: null,
    records: null,
    bus,
    stdout: sink,
    stderr: sink,
    stdin: process.stdin,
    connect,
  }
}

afterEach(async() => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("@ttt/harnesses module", () => {
  test("registers unified bindingProviders (priority 1), callerResolver, configParsers, and setup+hook commands", async() => {
    const registry = new ModuleRegistry()
    const mod = createHarnessesModule()
    registry.add(mod)

    expect(mod.commands?.map((command) => command.name)).toEqual(["setup", "hook"])
    expect(registry.bindingProviders().map((provider) => provider.kind)).toEqual(["claude", "codex", "opencode", "antigravity"])
    for (const provider of registry.bindingProviders()) {
      expect(provider.priority).toBe(1)
      expect(typeof provider.deliver).toBe("function")
      expect(typeof provider.discoverRoute).toBe("function")
    }
    expect(registry.callerResolvers()).toHaveLength(1)
    expect(registry.configParser("harnesses")).toBe(parseHarnessesJson)

    const antigravity = registry.bindingProvider("antigravity")
    expect(typeof antigravity?.isGone).toBe("function")
    expect(await antigravity?.isGone?.({ kind: "tmux", descriptor: "{}" })).toBe(false)
  })

  test("configParsers['harnesses'] returns strictly JSON-serializable { source, flags } and preserves opencode2 defaults", () => {
    const omitted = parseHarnessesJson(undefined, "config.jsonc")
    expect(omitted.source).toBe("shipped")
    expect(omitted.defaultName).toBeNull()
    expect(omitted.declared["opencode2"]?.bin).toBe("opencode2")
    expect(omitted.declared["opencode2"]?.ready.source).toBe("Ask anything\u2026")
    expect(omitted.declared["opencode2"]?.ready.flags).toBe("")

    const parsedJson = parseHarnessesJson(
      { opencode2: { default: true }, custom: { bin: "my-agent", ready: "^ready>" } },
      "config.jsonc",
    )
    expect(parsedJson.defaultName).toBe("opencode2")
    expect(parsedJson.declared["opencode2"]?.ready).not.toBeInstanceOf(RegExp)
    const roundTripped = JSON.parse(JSON.stringify(parsedJson)) as typeof parsedJson
    expect(roundTripped).toEqual(parsedJson)
    expect(compileSerializedPattern(roundTripped.declared["custom"]!.ready).test("ready>")).toBe(true)

    const hydrated = parseHarnesses(
      { opencode2: { default: true }, custom: { bin: "my-agent", ready: "^ready>" } },
      "config.jsonc",
    )
    expect(hydrated.defaultName).toBe("opencode2")
    expect(hydrated.declared["opencode2"]?.bin).toBe("opencode2")
    expect(hydrated.declared["custom"]?.ready).toBeInstanceOf(RegExp)
  })

  test("discoverRoute works per harness and onJoined/onLeft clean up files and emit cli.chat.titled", async() => {
    const home = await makeTempDir("harnesses-events")
    const settings = makeSettings(home, {
      chats: [{ harness: "claude", chat: "chat-new" }],
      antigravityServer: { address: "127.0.0.1:1234", token: "secret" },
    })
    const harnessRegistry = new HarnessRegistry(join(home, "presence"))

    const claudeRoute = await harnessRegistry.discoverRoute("claude", settings, "chat-new")
    expect(claudeRoute).toEqual({ trigger: join(home, "wake", "chat-new") })
    const codexRoute = await harnessRegistry.discoverRoute("codex", settings, "thread-1")
    expect(codexRoute).toEqual({ codexHome: settings.routeHomes.codexHome, cwd: process.cwd() })
    const opencodeRoute = await harnessRegistry.discoverRoute("opencode", settings, "session-1")
    expect(opencodeRoute).toBeNull()

    // Seed replaced Claude files to confirm onJoined removes them.
    await mkdir(join(home, "wake"), { recursive: true })
    await writeFile(join(home, "wake", "old-chat"), "old")
    await writeFile(join(home, "wake", "old-chat.fired"), "old")
    await writeFile(join(home, "wake", "claude-old-chat.title"), "{}")

    const bus = new EventBus<CliEventMap>()
    const titledEvents: CliEventMap["cli.chat.titled"][] = []
    bus.on(CliEvent.ChatTitled, ({ payload }) => { titledEvents.push(payload) })
    harnessRegistry.registerCliSubscribers(bus, makeContext(settings, bus))

    bus.emit(CliEvent.ChatJoined, {
      actor: { sessionId: "s1", teammateId: "t1", session: "work", teammate: "Senior2" },
      bindingId: "b1",
      kind: "claude",
      chat: "chat-new",
      route: JSON.stringify(claudeRoute),
      replace: true,
      replacedBindings: [{ kind: "claude", descriptor: "old-chat" }],
      changed: true,
    })
    await bus.flush()

    expect(existsSync(join(home, "wake", "old-chat"))).toBe(false)
    expect(existsSync(join(home, "wake", "old-chat.fired"))).toBe(false)
    expect(existsSync(join(home, "wake", "claude-old-chat.title"))).toBe(false)
    expect(titledEvents).toEqual([{ kind: "claude", teammate: "Senior2", title: undefined }])

    // onLeft removes Claude files for released bindings.
    bus.emit(CliEvent.TeammateLeft, {
      actor: { sessionId: "s1", teammateId: "t1", session: "work", teammate: "Senior2" },
      releasedBindings: [{ kind: "claude", descriptor: "chat-new" }],
      handoff: null,
    })
    await bus.flush()
    expect(existsSync(join(home, "wake", "claude-chat-new.title"))).toBe(false)

    // Rename emits cli.chat.titled deterministically.
    bus.emit(CliEvent.TeammateRenamed, {
      actor: { sessionId: "s1", teammateId: "t1", session: "work", teammate: "Senior2b" },
      previousName: "Senior2",
    })
    await bus.flush()
    expect(titledEvents).toHaveLength(2)
    expect(titledEvents[1]).toEqual({ kind: "claude", teammate: "Senior2b", title: undefined })
  })

  test("hook offline short-circuit never calls ctx.connect() when store is absent", async() => {
    const home = await makeTempDir("harnesses-hook-offline")
    const settings = makeSettings(home)
    const bus = new EventBus<CliEventMap>()
    let connectCalls = 0
    const ctx = makeContext(settings, bus, async() => { connectCalls += 1 })
    const harnessRegistry = new HarnessRegistry(join(home, "presence"))
    const hookRunner = new HookRunner(harnessRegistry, harnessRegistry.claude)

    await hookRunner.run(["opencode", "chat-123"], ctx)
    expect(connectCalls).toBe(0)
  })

  test("chatTitle formats new titles and preserves already prefixed titles", () => {
    const stamp = new Date(2026, 11, 18, 16, 45)
    expect(chatTitle("Senior", "", stamp)).toBe("Senior-181226_1645")
    expect(chatTitle("Senior", "old work", stamp)).toBe("Senior-181226_1645-old work")
    expect(chatTitle("Senior", "Senior-181226_1600", stamp)).toBeUndefined()
  })
})

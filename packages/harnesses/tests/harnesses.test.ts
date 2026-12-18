import { describe, expect, test } from "vitest"

import { ModuleRegistry } from "@ttt/core"

import { chatTitle, createHarnessesModule, parseHarnesses, shippedHarnesses } from "../src/index.ts"

describe("@ttt/harnesses module", () => {
  test("registers setup command, wake delivery handler, and seat probe via ModuleRegistry without daemon or tmux", async() => {
    const registry = new ModuleRegistry()
    const mod = createHarnessesModule()
    mod.register?.(registry)

    expect(registry.command("setup")?.name).toBe("setup")
    expect(registry.wakeDeliveryHandler()).toBeTypeOf("function")
    expect(registry.paneDeliveryHandler()).toBeUndefined()
    expect(registry.seatProbes()).toHaveLength(1)

    // Non-antigravity seat descriptor is ignored by the Antigravity probe.
    const probe = registry.seatProbes()[0]!
    expect(await probe({ kind: "tmux", descriptor: "{}" })).toBe(false)

    // Shipped presets & custom harness parsing.
    const shipped = shippedHarnesses()
    expect(Object.keys(shipped.declared)).toContain("claude")
    expect(Object.keys(shipped.declared)).toContain("codex")
    expect(Object.keys(shipped.declared)).toContain("opencode")

    const parsed = parseHarnesses({ opencode2: { default: true }, custom: { bin: "my-agent", ready: "^ready>" } }, "config.jsonc")
    expect(parsed.defaultName).toBe("opencode2")
    expect(parsed.declared["opencode2"]?.bin).toBe("opencode2")
    expect(parsed.declared["custom"]?.bin).toBe("my-agent")

    // Chat titling preserves existing prefixed titles and formats new ones.
    const stamp = new Date(2026, 11, 18, 16, 45)
    expect(chatTitle("Senior", "", stamp)).toBe("Senior-181226_1645")
    expect(chatTitle("Senior", "old work", stamp)).toBe("Senior-181226_1645-old work")
    expect(chatTitle("Senior", "Senior-181226_1600", stamp)).toBeUndefined()
  })
})

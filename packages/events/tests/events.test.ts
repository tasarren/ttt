import { describe, expect, test } from "vitest"

import { EventBus, EventSource } from "../src/index.ts"
import type { EventEnvelope } from "../src/index.ts"

type TestEvents = {
  "mail:sent": { id: string; to: string }
  "mail:done": { id: string }
}

describe("EventBus", () => {
  test("delivers JSON-serializable envelopes across on/once/off/onAny and drains chained async flush with error isolation", async() => {
    const errors: { message: string; type: string }[] = []
    const received: EventEnvelope[] = []
    const bus = new EventBus<TestEvents>({
      source: EventSource.Daemon,
      now: () => "2026-12-18T15:00:00.000Z",
      onError: (error, env) => {
        errors.push({ message: error instanceof Error ? error.message : String(error), type: env.type })
      },
    })

    const onceIds: string[] = []
    bus.once("mail:sent", (env) => {
      onceIds.push(env.payload.id)
    })

    const removable = (env: EventEnvelope<"mail:sent", { id: string; to: string }>): void => {
      received.push(env)
    }
    bus.on("mail:sent", removable)

    // Faulty sync and async subscribers must never block sibling subscribers.
    bus.on("mail:sent", () => {
      throw new Error("sync boom")
    })
    bus.on("mail:sent", async() => {
      await Promise.resolve()
      throw new Error("async boom")
    })

    // Async subscriber emits a follow-up event that flush() must also drain.
    const doneIds: string[] = []
    bus.on("mail:sent", async(env) => {
      await Promise.resolve()
      bus.emit("mail:done", { id: env.payload.id }, EventSource.Cli)
    })
    bus.on("mail:done", async(env) => {
      await Promise.resolve()
      doneIds.push(env.payload.id)
    })

    const wildcardTypes: string[] = []
    const unsubAny = bus.onAny((env) => {
      wildcardTypes.push(`${env.source}:${env.type}`)
    })

    const first = bus.emit("mail:sent", { id: "m1", to: "Planner" })
    expect(JSON.parse(JSON.stringify(first))).toEqual({
      type: "mail:sent",
      timestamp: "2026-12-18T15:00:00.000Z",
      source: "daemon",
      payload: { id: "m1", to: "Planner" },
    })

    await bus.flush()

    expect(onceIds).toEqual(["m1"])
    expect(received).toHaveLength(1)
    expect(doneIds).toEqual(["m1"])
    expect(wildcardTypes).toEqual(["daemon:mail:sent", "cli:mail:done"])
    expect(errors).toEqual([
      { message: "sync boom", type: "mail:sent" },
      { message: "async boom", type: "mail:sent" },
    ])

    // Removing handlers stops further delivery.
    bus.off("mail:sent", removable)
    unsubAny()
    bus.emit("mail:sent", { id: "m2", to: "Planner" })
    await bus.flush()

    expect(onceIds).toEqual(["m1"])
    expect(received).toHaveLength(1)
    expect(doneIds).toEqual(["m1", "m2"])
    expect(wildcardTypes).toEqual(["daemon:mail:sent", "cli:mail:done"])

    bus.clear()
    expect(bus.listenerCount()).toBe(0)
  })
})

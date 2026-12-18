import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, test } from "vitest"

import { DaemonEvent, DaemonState, DeliveryChannel, TTT_VERSION, TransportCode, UnavailableCode } from "@ttt/core"
import type { ConfigSectionParser, ControlRequest, ControlResponse, DaemonEventMap } from "@ttt/core"
import { connectDaemon } from "@ttt/daemon-client"
import { EventBus, EventSource } from "@ttt/events"
import type { EventEnvelope } from "@ttt/events"

import { DaemonConfig } from "../src/config/daemon-config.ts"
import { Dispatcher } from "../src/dispatch.ts"
import { RemoteWsServer } from "../src/ws-server.ts"

const INSTANCE_ID = randomUUID()
const CONFIG_REV = "a".repeat(64)
const SECRET = "ttt-test-bearer-secret-42"

function makeControl(home: string): (req: ControlRequest) => ControlResponse {
  return (req) => {
    if (req.op === "status") {
      return {
        v: 1,
        callId: req.callId,
        kind: "status",
        home,
        instanceId: INSTANCE_ID,
        packageVersion: TTT_VERSION,
        configRevision: CONFIG_REV,
        control: { min: 1, max: 1 },
        api: { min: 1, max: 1 },
        state: DaemonState.Ready,
        application: { kind: "unavailable", code: UnavailableCode.Starting },
      }
    }
    return { v: 1, callId: req.callId, kind: "stop", instanceId: INSTANCE_ID, state: DaemonState.Draining }
  }
}

describe("ACC-81: Unix + Remote WebSocket Bearer auth and live subscribe event stream", () => {
  test("enforces Bearer auth (header & frame), rejects missing/wrong tokens, and streams filtered events over Unix and WS", async(t) => {
    const scratch = fileURLToPath(new URL("../../../tmp/", import.meta.url))
    await mkdir(scratch, { recursive: true })
    const home = await mkdtemp(join(scratch, "ttt-ws-"))
    const sockPath = join(home, "ttt.sock")

    const bus = new EventBus<DaemonEventMap>({ source: EventSource.Daemon })
    const dispatcher = new Dispatcher({
      instanceId: INSTANCE_ID,
      control: makeControl(home),
      unavailable: () => TransportCode.Unavailable,
      bus,
    })

    const unixServer = createServer((socket) => {
      dispatcher.accept(socket)
    })
    await new Promise<void>((resolve, reject) => {
      unixServer.once("error", reject)
      unixServer.listen(sockPath, () => { resolve() })
    })

    // Refuses to start without a token.
    await expect(RemoteWsServer.start({
      settings: { enabled: true, host: "127.0.0.1", port: 0 },
      onConnection: (s) => { dispatcher.accept(s) },
      maxConnections: 16,
    })).rejects.toThrow(/remote\.token/)

    const wsServer = await RemoteWsServer.start({
      settings: { enabled: true, host: "127.0.0.1", port: 0, token: SECRET },
      onConnection: (s) => { dispatcher.accept(s) },
      maxConnections: 16,
    })
    const addr = wsServer.address()
    const wsUrl = `${addr.protocol}://${addr.host}:${addr.port}`

    t.onTestFinished(async() => {
      await wsServer.close()
      await new Promise<void>((resolve) => { unixServer.close(() => { resolve() }) })
      await rm(home, { recursive: true, force: true })
    })

    // 1. Wrong Bearer header token -> HTTP 401 before upgrade.
    await expect(connectDaemon({ kind: "ws", url: wsUrl, token: "wrong-token", authMode: "header" }))
      .rejects.toThrow(/unauthorized|401/i)

    // 2. Missing / wrong first-frame auth token -> UNAUTHORIZED.
    await expect(connectDaemon({ kind: "ws", url: wsUrl, token: "", authMode: "frame" }))
      .rejects.toThrow(/UNAUTHORIZED/i)
    await expect(connectDaemon({ kind: "ws", url: wsUrl, token: "wrong-token", authMode: "frame" }))
      .rejects.toThrow(/UNAUTHORIZED/i)

    // 3. Valid Unix client, valid WS header client (filtered), valid WS frame client (unfiltered).
    const unixClient = await connectDaemon({ kind: "unix", socketPath: sockPath })
    const wsHeaderClient = await connectDaemon({ kind: "ws", url: wsUrl, token: SECRET, authMode: "header" })
    const wsFrameClient = await connectDaemon({ kind: "ws", url: wsUrl, token: SECRET, authMode: "frame" })
    t.onTestFinished(async() => {
      await Promise.all([unixClient.close(), wsHeaderClient.close(), wsFrameClient.close()])
    })

    expect((await unixClient.status()).instanceId).toBe(INSTANCE_ID)
    expect((await wsHeaderClient.status()).instanceId).toBe(INSTANCE_ID)
    expect((await wsFrameClient.status()).instanceId).toBe(INSTANCE_ID)

    const unixEvents: EventEnvelope[] = []
    const wsFilteredEvents: EventEnvelope[] = []
    const wsAllEvents: EventEnvelope[] = []

    const unsubUnix = await unixClient.subscribe(undefined, (env) => { unixEvents.push(env) })
    const unsubWsFiltered = await wsHeaderClient.subscribe({ types: ["daemon.delivery.completed"] }, (env) => { wsFilteredEvents.push(env) })
    const unsubWsAll = await wsFrameClient.subscribe(undefined, (env) => { wsAllEvents.push(env) })

    bus.emit("daemon.started", { home, instanceId: INSTANCE_ID, incarnation: randomUUID(), configRevision: CONFIG_REV })
    bus.emit(DaemonEvent.DeliveryCompleted, {
      token: "tok-1",
      bindingId: randomUUID(),
      recipientId: randomUUID(),
      channel: DeliveryChannel.Wake,
      accepted: ["ttt-20261218-150000-deadbeef"],
      retried: 0,
      dropped: 0,
    })

    // Wait briefly for frames to flush over local loopback + Unix socket.
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(unixEvents.map((e) => e.type)).toEqual(["daemon.started", "daemon.delivery.completed"])
    expect(wsFilteredEvents.map((e) => e.type)).toEqual(["daemon.delivery.completed"])
    expect(wsAllEvents.map((e) => e.type)).toEqual(["daemon.started", "daemon.delivery.completed"])

    unsubUnix()
    unsubWsFiltered()
    unsubWsAll()
  })

  test("DaemonConfig.load delegates static configParsers and enforces JSON-serializable slices", async(t) => {
    const scratch = fileURLToPath(new URL("../../../tmp/", import.meta.url))
    await mkdir(scratch, { recursive: true })
    const home = await mkdtemp(join(scratch, "ttt-cfg-"))
    t.onTestFinished(async() => {
      await rm(home, { recursive: true, force: true })
    })

    const parsers = new Map<string, ConfigSectionParser>([
      ["custom", (raw) => (raw === undefined ? { mode: "default" } : raw)],
    ])
    const omitted = await DaemonConfig.load(home, parsers)
    expect(omitted.moduleSlices["custom"]).toEqual({ mode: "default" })

    await writeFile(join(home, "config.jsonc"), JSON.stringify({ custom: { mode: "active", pattern: { source: "^ok$", flags: "" } } }))
    const loaded = await DaemonConfig.load(home, parsers)
    expect(loaded.moduleSlices["custom"]).toEqual({ mode: "active", pattern: { source: "^ok$", flags: "" } })
    expect(JSON.parse(JSON.stringify(loaded.moduleSlices["custom"]))).toEqual(loaded.moduleSlices["custom"])

    const badParsers = new Map<string, ConfigSectionParser>([
      ["custom", () => undefined],
    ])
    await expect(DaemonConfig.load(home, badParsers)).rejects.toThrow(/non-JSON-serializable/)
  })
})

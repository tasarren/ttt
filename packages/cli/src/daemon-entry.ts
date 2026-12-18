import { join } from "node:path"

import { CliError, ModuleRegistry, errorMessage } from "@ttt/core"
import type { ConfigSectionParser, DaemonEventMap } from "@ttt/core"
import {
  DaemonConfig,
  DaemonServer,
  HomeOwnership,
  START_TIMEOUT_MS,
  callerEnv,
  controlProtocol,
  isBusy,
  stopDaemon,
} from "@ttt/daemon"
import type { LaunchOptions, LoadedDaemonConfig } from "@ttt/daemon"
import { EventBus, EventSource } from "@ttt/events"
import { createHarnessesModule, parseHarnessesJson } from "@ttt/harnesses"
import { createTmuxModule, parseTmuxConfig, tmuxEnabled } from "@ttt/tmux"

const STATIC_CONFIG_PARSERS: ReadonlyMap<string, ConfigSectionParser> = new Map<string, ConfigSectionParser>([
  ["tmux", parseTmuxConfig],
  ["harnesses", parseHarnessesJson],
])

async function reportIpcError(instanceId: string, error: unknown, defaultExit: number): Promise<void> {
  const exitCode = error instanceof CliError ? error.exitCode : defaultExit
  process.exitCode = exitCode
  if (!process.connected || process.send === undefined) return
  await new Promise<void>((resolve) => {
    process.send!({ kind: "error", instanceId, message: errorMessage(error), exitCode }, () => { resolve() })
  })
}

async function buildDaemonRegistry(config: LoadedDaemonConfig): Promise<ModuleRegistry> {
  const env = callerEnv()
  const registry = new ModuleRegistry()
  registry.add(createHarnessesModule({
    antigravityPresenceDir: join(env.routeHomes.antigravityHome, "presence"),
  }))
  if (await tmuxEnabled(config.settings, env)) {
    registry.add(createTmuxModule({ tmux: config.settings.tmux }))
  }
  return registry
}

/**
 * CLI-owned daemon candidate entrypoint: loads config, acquires ownership, builds a `ModuleRegistry`
 * with `@ttt/harnesses` and optional `@ttt/tmux`, and delegates to `@ttt/daemon`'s `serve()`.
 */
export async function runDaemonCandidate(options: LaunchOptions, foreground = false): Promise<void> {
  process.umask(0o077)
  const home = await HomeOwnership.canonical(options.home, true)
  if (home === undefined) throw new Error("home unavailable")
  const ownership = new HomeOwnership(home)

  const config = await DaemonConfig.load(home, STATIC_CONFIG_PARSERS).catch(async(error: unknown) => {
    if (foreground) throw error
    await reportIpcError(options.instanceId, error, 2)
    return null
  })
  if (config === null) return

  if (options.replaceInstanceId !== undefined) {
    try {
      await stopDaemon(home, options.replaceInstanceId)
    } catch(error) {
      await reportIpcError(options.instanceId, error, 4)
      return
    }
  }

  let release: () => void
  try {
    release = ownership.acquire()
  } catch(error) {
    if (isBusy(error)) { process.exitCode = 75; return }
    throw error
  }

  const gate = foreground ? { promise: Promise.resolve(), cleanup: () => {} } : createIpcGate(options.instanceId)
  const startupTimer = foreground
    ? setTimeout(() => { process.stderr.write("daemon preparation timed out\n"); process.exit(1) }, START_TIMEOUT_MS)
    : undefined

  try {
    await ownership.recoverSocket()
    const registry = await buildDaemonRegistry(config)
    const bus = new EventBus<DaemonEventMap>({ source: EventSource.Daemon })
    const workerUrl = import.meta.url.endsWith(".ts")
      ? new URL("../../daemon/src/worker.ts", import.meta.url)
      : new URL("./daemon-worker.mjs", import.meta.url)
    await new DaemonServer({
      home,
      instanceId: options.instanceId,
      config,
      workerUrl,
      activate: gate.promise,
      registry,
      bus,
      onPrepared: () => {
        clearTimeout(startupTimer)
        if (!foreground) process.send?.({ kind: "prepared", instanceId: options.instanceId })
      },
      releaseOwnership: release,
    }).run()
  } finally {
    clearTimeout(startupTimer)
    gate.cleanup()
    release()
    if (process.connected) process.disconnect?.()
  }
}

function createIpcGate(instanceId: string): { promise: Promise<void>; cleanup: () => void } {
  let settled = false
  let grant!: () => void
  let deny!: (error: Error) => void
  const promise = new Promise<void>((resolve, reject) => { grant = resolve; deny = reject })
  void promise.catch(() => {})
  const onMessage = (value: unknown): void => {
    if (!settled && controlProtocol.isActivation(value, "grant", instanceId)) { settled = true; grant() }
  }
  const onDisconnect = (): void => {
    if (!settled) { settled = true; deny(new Error("guardian disconnected before activation")) }
  }
  process.on("message", onMessage)
  process.on("disconnect", onDisconnect)
  if (!process.connected) onDisconnect()
  return {
    promise,
    cleanup: () => {
      process.off("message", onMessage)
      process.off("disconnect", onDisconnect)
    },
  }
}

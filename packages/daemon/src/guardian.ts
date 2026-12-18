import { spawn } from "node:child_process"
import { performance } from "node:perf_hooks"

import { CliError, errorMessage } from "@ttt/core"
import { START_TIMEOUT_MS, STOP_TIMEOUT_MS, isActivation, isStartupError } from "./protocol.ts"
import type { StartupError } from "./protocol.ts"
import { DaemonConfig } from "./settings.ts"
import type { LoadedDaemonConfig } from "./settings.ts"
import { HomeOwnership, isBusy } from "./ownership.ts"
import { DaemonServer } from "./serve.ts"
import { stopDaemon } from "./start.ts"

export type LaunchOptions = { home: string; binPath: string; instanceId: string; replaceInstanceId?: string }

function sendError(error: StartupError): Promise<void> {
  if (!process.connected || process.send === undefined) return Promise.resolve()
  return new Promise<void>((resolve) => {
    process.send!(error, () => { resolve() })
  })
}

/** Temporary supervisor; activation permanently ends its permission to kill the candidate. */
export async function guardian(options: LaunchOptions): Promise<void> {
  const timeout = options.replaceInstanceId !== undefined ? START_TIMEOUT_MS + STOP_TIMEOUT_MS : START_TIMEOUT_MS
  const deadline = performance.now() + timeout
  const args = [...process.execArgv, options.binPath, "--ttt-candidate", options.home, options.instanceId,
    ...(options.replaceInstanceId === undefined ? [] : ["--replace", options.replaceInstanceId])]
  const child = spawn(process.execPath, args, { stdio: ["ignore", "inherit", "inherit", "ipc"] })
  let granted = false
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { if (!granted) child.kill("SIGKILL") }, timeout)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code) => {
      clearTimeout(timer)
      if (!granted && code !== 0 && code !== 75) process.exitCode = 1
      resolve()
    })
    child.on("message", (value: unknown) => {
      if (isStartupError(value, options.instanceId)) {
        clearTimeout(timer)
        process.exitCode = value.exitCode
        void sendError(value).finally(() => {
          if (child.connected) child.disconnect()
          if (process.connected) process.disconnect?.()
          resolve()
        })
        return
      }
      if (granted || !isActivation(value, "prepared", options.instanceId)) return
      if (performance.now() >= deadline) { child.kill("SIGKILL"); return }
      granted = true
      clearTimeout(timer)
      // ponytail: delivery error is uncertain. Never kill after a grant may have reached the owner.
      child.send({ kind: "grant", instanceId: options.instanceId }, (error) => {
        if (error) process.stderr.write(`ttt guardian: ${error.message}\n`)
        if (child.connected) child.disconnect()
        child.unref()
        if (process.connected) process.disconnect?.()
        resolve()
      })
    })
  })
}

export async function candidate(options: LaunchOptions, foreground = false): Promise<void> {
  process.umask(0o077)
  const home = await HomeOwnership.canonical(options.home, true)
  if (home === undefined) throw new Error("home unavailable")
  const ownership = new HomeOwnership(home)
  // DEC-170: load and validate runtime config once before stopping any running daemon or acquiring ownership.
  let config: LoadedDaemonConfig
  try {
    config = await DaemonConfig.load(home)
  } catch(error) {
    if (foreground) throw error
    const exitCode = error instanceof CliError ? error.exitCode : 2
    await sendError({ kind: "error", instanceId: options.instanceId, message: errorMessage(error), exitCode })
    process.exitCode = exitCode
    return
  }
  if (options.replaceInstanceId !== undefined) {
    try {
      await stopDaemon(home, options.replaceInstanceId)
    } catch(error) {
      const exitCode = error instanceof CliError ? error.exitCode : 4
      await sendError({ kind: "error", instanceId: options.instanceId, message: errorMessage(error), exitCode })
      process.exitCode = exitCode
      return
    }
  }
  let release: () => void
  try { release = ownership.acquire() } catch(error) {
    if (isBusy(error)) { process.exitCode = 75; return }
    throw error
  }
  let granted = foreground
  let grant!: () => void
  let deny!: (error: Error) => void
  const activate = foreground ? Promise.resolve() : new Promise<void>((resolve, reject) => { grant = resolve; deny = reject })
  void activate.catch(() => {}) // serve observes this rejection after preparation.
  const message = (value: unknown): void => {
    if (!granted && isActivation(value, "grant", options.instanceId)) { granted = true; grant() }
  }
  const disconnect = (): void => { if (!granted) deny(new Error("guardian disconnected before activation")) }
  if (!foreground) {
    process.on("message", message)
    process.on("disconnect", disconnect)
    if (!process.connected) deny(new Error("candidate requires guardian IPC"))
  }
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  if (foreground) startupTimer = setTimeout(() => { process.stderr.write("daemon preparation timed out\n"); process.exit(1) }, START_TIMEOUT_MS)
  try {
    await ownership.recoverSocket()
    // A source checkout resolves its worker beside this module; a built package uses the bundled worker.
    const workerUrl = import.meta.url.endsWith(".ts") ? new URL("./worker.ts", import.meta.url)
      : new URL("./daemon-worker.mjs", import.meta.url)
    await new DaemonServer({ home, instanceId: options.instanceId, config, workerUrl, activate,
      onPrepared: () => {
        clearTimeout(startupTimer)
        if (!foreground) process.send?.({ kind: "prepared", instanceId: options.instanceId })
      }, releaseOwnership: release }).run()
  } finally {
    clearTimeout(startupTimer)
    process.off("message", message)
    process.off("disconnect", disconnect)
    release()
    if (process.connected) process.disconnect?.()
  }
}

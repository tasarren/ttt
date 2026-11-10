import { spawn } from "node:child_process"
import { performance } from "node:perf_hooks"

import { START_TIMEOUT_MS, isActivation } from "../protocol.ts"
import { acquireOwnership, canonicalHome, isBusy, recoverSocket } from "./ownership.ts"
import { serve } from "./serve.ts"

export type LaunchOptions = { home: string; binPath: string; configRevision: string; instanceId: string }

/** Temporary supervisor; activation permanently ends its permission to kill the candidate. */
export async function guardian(options: LaunchOptions): Promise<void> {
  const deadline = performance.now() + START_TIMEOUT_MS
  const child = spawn(process.execPath, [...process.execArgv, options.binPath, "--ttt-candidate", options.home,
    options.instanceId, options.configRevision], { stdio: ["ignore", "inherit", "inherit", "ipc"] })
  let granted = false
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { if (!granted) child.kill("SIGKILL") }, START_TIMEOUT_MS)
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code) => {
      clearTimeout(timer)
      if (!granted && code !== 0 && code !== 75) process.exitCode = 1
      resolve()
    })
    child.on("message", (value: unknown) => {
      if (granted || !isActivation(value, "prepared", options.instanceId)) return
      if (performance.now() >= deadline) { child.kill("SIGKILL"); return }
      granted = true
      clearTimeout(timer)
      // ponytail: delivery error is uncertain. Never kill after a grant may have reached the owner.
      child.send({ kind: "grant", instanceId: options.instanceId }, (error) => {
        if (error) process.stderr.write(`ttt guardian: ${error.message}\n`)
        if (child.connected) child.disconnect()
        child.unref()
        resolve()
      })
    })
  })
}

export async function candidate(options: LaunchOptions, foreground = false): Promise<void> {
  process.umask(0o077)
  const home = await canonicalHome(options.home, true)
  if (home === undefined) throw new Error("home unavailable")
  let release: () => void
  try { release = acquireOwnership(home) } catch(error) {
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
    await recoverSocket(home)
    // A source checkout resolves its worker beside this module; a built package uses the bundled worker.
    const workerUrl = import.meta.url.endsWith(".ts") ? new URL("./worker.ts", import.meta.url)
      : new URL("./daemon-worker.mjs", import.meta.url)
    await serve({ home, instanceId: options.instanceId, configRevision: options.configRevision, workerUrl, activate,
      onPrepared: () => {
        clearTimeout(startupTimer)
        if (!foreground) process.send?.({ kind: "prepared", instanceId: options.instanceId })
      }, releaseOwnership: release })
  } finally {
    clearTimeout(startupTimer)
    process.off("message", message)
    process.off("disconnect", disconnect)
    release()
    if (process.connected) process.disconnect?.()
  }
}

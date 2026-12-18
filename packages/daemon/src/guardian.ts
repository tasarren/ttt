import { spawn } from "node:child_process"
import { performance } from "node:perf_hooks"

import { START_TIMEOUT_MS, STOP_TIMEOUT_MS, controlProtocol } from "./protocol.ts"
import type { StartupError } from "./protocol.ts"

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
  const args = [
    ...process.execArgv,
    options.binPath,
    "--ttt-candidate",
    options.home,
    options.instanceId,
    ...(options.replaceInstanceId === undefined ? [] : ["--replace", options.replaceInstanceId]),
  ]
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
      if (controlProtocol.isStartupError(value, options.instanceId)) {
        clearTimeout(timer)
        process.exitCode = value.exitCode
        void sendError(value).finally(() => {
          if (child.connected) child.disconnect()
          if (process.connected) process.disconnect?.()
          resolve()
        })
        return
      }
      if (granted || !controlProtocol.isActivation(value, "prepared", options.instanceId)) return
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

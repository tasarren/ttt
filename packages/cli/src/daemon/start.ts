import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import { lstat, mkdir, rename } from "node:fs/promises"
import { createConnection } from "node:net"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"

import { isErrno } from "@ttt/board"

import { CliError, errorMessage } from "../cli-error.ts"
import { CONTROL_LIMIT, CONTROL_TIMEOUT_MS, START_TIMEOUT_MS, STOP_TIMEOUT_MS, ControlCode, ControlError, DaemonState, parseControlResponse } from "../protocol.ts"
import type { ControlRequest, ControlResponse, StatusResponse } from "../protocol.ts"
import { daemonSettings } from "../settings.ts"
import { canonicalHome, probeOwnership, socketPath } from "./ownership.ts"

export type StartOptions = { home: string; binPath: string; configRevision: string }
export type DaemonStatus = StatusResponse | { state: "stopped" | "unreachable"; home: string }

function missingEndpoint(error: unknown): boolean {
  return isErrno(error, "ENOENT") || isErrno(error, "ECONNREFUSED")
}

function control(home: string, request: ControlRequest, timeout = CONTROL_TIMEOUT_MS): Promise<ControlResponse> {
  return new Promise((resolveReply, reject) => {
    const socket = createConnection(socketPath(home))
    let buffer = Buffer.alloc(0)
    let settled = false
    const done = (error?: Error, response?: ControlResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else if (response) resolveReply(response)
    }
    const timer = setTimeout(() => { done(new CliError("daemon control timed out", 4)) }, Math.max(1, timeout))
    socket.once("connect", () => { socket.write(`${JSON.stringify(request)}\n`) })
    socket.on("data", (chunk: Buffer) => {
      if (buffer.length + chunk.length > CONTROL_LIMIT) { done(new CliError("oversized daemon control response", 4)); return }
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      try {
        if (newline !== buffer.length - 1) throw new CliError("extra daemon control data", 4)
        done(undefined, parseControlResponse(buffer.subarray(0, newline), request.callId))
      } catch(error) {
        done(error instanceof ControlError ? new CliError(`incompatible daemon control: ${error.code}`, 4)
          : error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.once("error", (error) => { done(error) })
    socket.once("end", () => { if (!settled) done(new CliError("daemon closed without a control response", 4)) })
  })
}
async function status(home: string, timeout = CONTROL_TIMEOUT_MS): Promise<StatusResponse> {
  const response = await control(home, { v: 1, callId: randomUUID(), op: "status" }, timeout)
  if (response.kind !== "status") throw new CliError(response.kind === "error" ? response.code : "invalid status response", 4)
  if (response.home !== home) throw new CliError("daemon reports a different canonical home", 4)
  return response
}

export async function daemonStatus(input: string): Promise<DaemonStatus> {
  const home = await canonicalHome(input, false)
  if (home === undefined) return { state: "stopped", home: resolve(input) }
  try { return await status(home) } catch(error) {
    if (!missingEndpoint(error)) throw error
    const lock = probeOwnership(home)
    return { state: lock === "available" || lock === "missing" ? "stopped" : "unreachable", home }
  }
}

export async function startDaemon(options: StartOptions): Promise<StatusResponse> {
  const deadline = performance.now() + START_TIMEOUT_MS
  const home = await canonicalHome(options.home, true)
  if (home === undefined) throw new CliError("home unavailable", 4)
  try {
    const found = await status(home, 250)
    if (found.state === DaemonState.Ready || found.state === DaemonState.Unavailable) return found
  } catch(error) {
    // A responding but incompatible owner is not a missing endpoint or permission to launch a competitor.
    if (!missingEndpoint(error)) throw error
  }
  const logs = join(home, "logs")
  await mkdir(logs, { recursive: true, mode: 0o700 })
  const directory = await lstat(logs)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new CliError("logs must be a real directory", 4)
  const path = join(logs, "daemon.log")
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new CliError("daemon.log must be a regular file", 4)
    if (stat.size >= 5 * 1024 * 1024) await rename(path, `${path}.1`)
  } catch(error) {
    if (!isErrno(error, "ENOENT")) throw error
  }
  const fd = openSync(path, "a", 0o600)
  let launchError: Error | undefined
  try {
    const supervisor = spawn(process.execPath, [...process.execArgv, options.binPath, "--ttt-guardian", home,
      randomUUID(), options.configRevision], { detached: true, stdio: ["ignore", fd, fd] })
    supervisor.once("error", (error) => { launchError = error })
    supervisor.unref()
  } finally { closeSync(fd) }
  let last: Error | undefined
  do {
    if (launchError) throw launchError
    try {
      const found = await status(home, Math.min(250, Math.max(1, deadline - performance.now())))
      if (found.state === DaemonState.Ready || found.state === DaemonState.Unavailable) return found
    } catch(error) {
      if (!missingEndpoint(error)) throw error
      last = error instanceof Error ? error : new Error(String(error))
    }
    await delay(25)
  } while (performance.now() < deadline)
  throw new CliError(`daemon startup unresolved within ${START_TIMEOUT_MS} ms${last ? `: ${last.message}` : ""}`, 4)
}

/** Starts this home's daemon and returns it once its application store is ready; otherwise refuses with the reason (exit 4). */
export async function readyDaemon(binPath: string): Promise<{ home: string; incarnation: string; configRevision: string }> {
  const { home, configRevision } = await daemonSettings()
  const status = await startDaemon({ home, configRevision, binPath })
  if ("application" in status && status.application.kind === "ready") return { home: status.home, incarnation: status.application.incarnation, configRevision }
  const code = "application" in status && status.application.kind === "unavailable" ? status.application.code : "STARTING"
  if (code === "MIGRATION_REQUIRED") throw new CliError("this home has JSON history and no application store; run ttt migrate first (MIGRATION_REQUIRED)", 4)
  throw new CliError(`daemon application store is not ready: ${code}`, 4)
}

export async function stopDaemon(input: string): Promise<{ state: "stopped"; instanceId: string | null }> {
  const deadline = performance.now() + STOP_TIMEOUT_MS
  const home = await canonicalHome(input, false)
  if (home === undefined) return { state: "stopped", instanceId: null }
  let target: StatusResponse
  try { target = await status(home, Math.min(CONTROL_TIMEOUT_MS, deadline - performance.now())) } catch(error) {
    if (!missingEndpoint(error)) throw error
    const lock = probeOwnership(home)
    if (lock === "available" || lock === "missing") return { state: "stopped", instanceId: null }
    throw new CliError(`owner is held or unreachable: ${errorMessage(error)}`, 4)
  }
  let response: ControlResponse | undefined
  try {
    response = await control(home, { v: 1, callId: randomUUID(), op: "stop", instanceId: target.instanceId },
      Math.min(CONTROL_TIMEOUT_MS, Math.max(1, deadline - performance.now())))
  } catch { /* A lost stop response still needs positive release confirmation for this observed instance. */ }
  if (response?.kind === "error" && response.code !== ControlCode.Stale) throw new CliError(response.code, 4)
  if (response !== undefined && response.kind !== "error" && (response.kind !== "stop" || response.instanceId !== target.instanceId)) {
    throw new CliError("invalid stop acknowledgment", 4)
  }
  do {
    try {
      const current = await status(home, Math.min(250, Math.max(1, deadline - performance.now())))
      if (current.instanceId !== target.instanceId) return { state: "stopped", instanceId: target.instanceId }
    } catch { /* Endpoint absence alone never proves release of ownership. */ }
    if (probeOwnership(home) === "available") return { state: "stopped", instanceId: target.instanceId }
    await delay(25)
  } while (performance.now() < deadline)
  throw new CliError(`shutdown of ${target.instanceId} is incomplete`, 4)
}

export async function restartDaemon(options: StartOptions): Promise<StatusResponse> {
  await stopDaemon(options.home)
  return startDaemon(options)
}

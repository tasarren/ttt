import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import { lstat, mkdir, rename } from "node:fs/promises"
import { createConnection } from "node:net"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

import { CliError, errorMessage, isErrno } from "@ttt/core"
import { CONTROL_LIMIT, CONTROL_TIMEOUT_MS, START_TIMEOUT_MS, STOP_TIMEOUT_MS, ControlCode, ControlError, DaemonState, controlProtocol } from "./protocol.ts"
import type { ConfigResponse, ControlRequest, ControlResponse, StatusResponse } from "./protocol.ts"
import { daemonHome } from "./config/env.ts"
import type { CallerEnv } from "./config/env.ts"
import { deserializeRuntimeSettings } from "./config/config-codec.ts"
import type { Settings } from "./config/config-codec.ts"
import { HomeOwnership, socketPath } from "./ownership.ts"

const exec = promisify(execFile)

export type StartOptions = { home: string; binPath: string }
export type DaemonStatus = StatusResponse | { state: "stopped" | "unreachable"; home: string }
export type SnapshotRef = { configRevision: string; instanceId: string }
export type ClientConfig = { settings: Settings; configRevision: string; instanceId: string }

/** Refuse to mix runtime settings from one daemon snapshot with an operation on another owner/revision. */
export function assertSnapshot(expected: SnapshotRef, actual: SnapshotRef): void {
  if (actual.instanceId !== expected.instanceId || actual.configRevision !== expected.configRevision) {
    throw new CliError("daemon restarted with new settings during command; retry", 4)
  }
}

function missingEndpoint(error: unknown): boolean {
  return isErrno(error, "ENOENT") || isErrno(error, "ECONNREFUSED") || isErrno(error, "ECONNRESET")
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
        done(undefined, controlProtocol.parseControlResponse(buffer.subarray(0, newline), request.callId))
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

async function configOf(home: string, timeout = CONTROL_TIMEOUT_MS): Promise<ConfigResponse> {
  const response = await control(home, { v: 1, callId: randomUUID(), op: "config" }, timeout)
  if (response.kind !== "config") throw new CliError(response.kind === "error" ? response.code : "invalid config response", 4)
  if (response.home !== home) throw new CliError("daemon reports a different canonical home", 4)
  return response
}

export async function daemonStatus(input: string): Promise<DaemonStatus> {
  const home = await HomeOwnership.canonical(input, false)
  if (home === undefined) return { state: "stopped", home: resolve(input) }
  try { return await status(home) } catch(error) {
    if (!missingEndpoint(error)) throw error
    const lock = new HomeOwnership(home).probe()
    return { state: lock === "available" || lock === "missing" ? "stopped" : "unreachable", home }
  }
}

export async function daemonConfigIfRunning(input: string): Promise<ConfigResponse | null> {
  const home = await HomeOwnership.canonical(input, false)
  if (home === undefined) return null
  try { return await configOf(home) } catch(error) {
    if (missingEndpoint(error)) return null
    throw error
  }
}

export async function daemonConfig(home: string, binPath: string): Promise<ConfigResponse> {
  const started = await startDaemon({ home, binPath })
  return configOf(started.home)
}

export async function loadClientSettings(env: CallerEnv, binPath: string): Promise<ClientConfig> {
  const response = await daemonConfig(env.home, binPath)
  return { settings: { ...deserializeRuntimeSettings(response.settings), ...env }, configRevision: response.configRevision, instanceId: response.instanceId }
}

/** Daemon-owned disk config inspection/validation without starting or keeping a daemon running. */
export async function diskConfig(home: string, mode: "show" | "validate", binPath: string): Promise<string> {
  try {
    const { stdout } = await exec(process.execPath, [...process.execArgv, binPath, "--ttt-config-disk", resolve(home), mode])
    return stdout
  } catch(error) {
    const failed = error as { code?: unknown; stderr?: string }
    const message = (failed.stderr ?? "").trim().replace(/^ttt:\s*/, "") || errorMessage(error)
    throw new CliError(message, typeof failed.code === "number" && failed.code > 0 ? failed.code : 2)
  }
}

async function launch(options: StartOptions, replaceInstanceId: string | null): Promise<StatusResponse> {
  const coldStartTimeoutMs = Math.max(START_TIMEOUT_MS, 15_000)
  const timeout = replaceInstanceId !== null ? coldStartTimeoutMs + STOP_TIMEOUT_MS : coldStartTimeoutMs
  const deadline = performance.now() + timeout
  const home = await HomeOwnership.canonical(options.home, true)
  if (home === undefined) throw new CliError("home unavailable", 4)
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
  const instanceId = randomUUID()
  const fd = openSync(path, "a", 0o600)
  const failed: { launch: Error | undefined; startup: CliError | undefined } = { launch: undefined, startup: undefined }
  const startupError = (): CliError | undefined => failed.startup
  const launchError = (): Error | undefined => failed.launch
  const args = [...process.execArgv, options.binPath, "--ttt-guardian", home, instanceId,
    ...(replaceInstanceId === null ? [] : ["--replace", replaceInstanceId])]
  const supervisor = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd, "ipc"] })
  try {
    supervisor.once("error", (error) => { failed.launch = error })
    supervisor.on("message", (value: unknown) => {
      if (controlProtocol.isStartupError(value, instanceId)) failed.startup = new CliError(value.message, value.exitCode)
    })
    supervisor.unref()
  } finally { closeSync(fd) }
  let last: Error | undefined
  try {
    do {
      const startup = startupError()
      if (startup !== undefined) throw startup
      const launch = launchError()
      if (launch !== undefined) throw launch
      try {
        const found = await status(home, Math.min(250, Math.max(1, deadline - performance.now())))
        if (found.state === DaemonState.Ready || found.state === DaemonState.Unavailable) {
          if (replaceInstanceId === null || found.instanceId === instanceId) return found
          if (found.instanceId !== replaceInstanceId) {
            throw new CliError(`concurrent daemon owner ${found.instanceId} started during restart`, 4)
          }
        }
      } catch(error) {
        if (!missingEndpoint(error)) throw error
        last = error instanceof Error ? error : new Error(String(error))
      }
      await delay(25)
    } while (performance.now() < deadline)
    const startup = startupError()
    if (startup !== undefined) throw startup
    throw new CliError(`daemon startup unresolved within ${timeout} ms${last ? `: ${last.message}` : ""}`, 4)
  } finally {
    if (supervisor.connected) supervisor.disconnect()
  }
}

export async function startDaemon(options: StartOptions): Promise<StatusResponse> {
  const home = await HomeOwnership.canonical(options.home, true)
  if (home === undefined) throw new CliError("home unavailable", 4)
  try {
    const found = await status(home, 250)
    if (found.state === DaemonState.Ready || found.state === DaemonState.Unavailable) return found
  } catch(error) {
    // A responding but incompatible owner is not a missing endpoint or permission to launch a competitor.
    if (!missingEndpoint(error)) throw error
  }
  return launch(options, null)
}

/** Verify a daemon status response matches the caller's snapshot and has a ready application store. */
export function readyStatus(found: StatusResponse, expected?: SnapshotRef): { home: string; incarnation: string; configRevision: string; instanceId: string } {
  if (expected !== undefined) assertSnapshot(expected, found)
  if (found.state === DaemonState.Ready && found.application.kind === "ready") {
    return { home: found.home, incarnation: found.application.incarnation, configRevision: found.configRevision, instanceId: found.instanceId }
  }
  const code = found.application.kind === "unavailable" ? found.application.code : found.state.toUpperCase()
  if (code === "MIGRATION_REQUIRED") throw new CliError("this home has JSON history and no application store; run ttt migrate first (MIGRATION_REQUIRED)", 4)
  throw new CliError(`daemon application store is not ready: ${code}`, 4)
}

/** Starts this home's daemon and returns it once its application store is ready; otherwise refuses with the reason (exit 4). */
export async function readyDaemon(binPath: string, expected?: SnapshotRef): Promise<{ home: string; incarnation: string; configRevision: string; instanceId: string }> {
  const home = daemonHome()
  const found = await startDaemon({ home, binPath })
  return readyStatus(found, expected)
}

export async function stopDaemon(input: string, expectedInstanceId?: string): Promise<{ state: "stopped"; instanceId: string | null }> {
  const deadline = performance.now() + STOP_TIMEOUT_MS
  const home = await HomeOwnership.canonical(input, false)
  if (home === undefined) return { state: "stopped", instanceId: null }
  let target: StatusResponse
  try { target = await status(home, Math.min(CONTROL_TIMEOUT_MS, deadline - performance.now())) } catch(error) {
    if (!missingEndpoint(error)) throw error
    const lock = new HomeOwnership(home).probe()
    if (lock === "available" || lock === "missing") return { state: "stopped", instanceId: null }
    throw new CliError(`owner is held or unreachable: ${errorMessage(error)}`, 4)
  }
  if (expectedInstanceId !== undefined && target.instanceId !== expectedInstanceId) {
    throw new CliError(`concurrent daemon owner ${target.instanceId} replaced ${expectedInstanceId}`, 4)
  }
  let response: ControlResponse | undefined
  try {
    response = await control(home, { v: 1, callId: randomUUID(), op: "stop", instanceId: target.instanceId },
      Math.min(CONTROL_TIMEOUT_MS, Math.max(1, deadline - performance.now())))
  } catch { /* A lost stop response still needs positive release confirmation for this observed instance. */ }
  if (response?.kind === "error" && response.code !== ControlCode.Stale) throw new CliError(response.code, 4)
  if (response?.kind === "error" && response.code === ControlCode.Stale && expectedInstanceId !== undefined) {
    throw new CliError(`concurrent daemon owner ${response.instanceId} replaced ${expectedInstanceId}`, 4)
  }
  if (response !== undefined && response.kind !== "error" && (response.kind !== "stop" || response.instanceId !== target.instanceId)) {
    throw new CliError("invalid stop acknowledgment", 4)
  }
  do {
    try {
      const current = await status(home, Math.min(250, Math.max(1, deadline - performance.now())))
      if (current.instanceId !== target.instanceId) {
        if (expectedInstanceId !== undefined) throw new CliError(`concurrent daemon owner ${current.instanceId} replaced ${expectedInstanceId}`, 4)
        return { state: "stopped", instanceId: target.instanceId }
      }
    } catch(error) {
      if (error instanceof CliError && error.message.startsWith("concurrent daemon owner ")) throw error
      /* Endpoint absence alone never proves release of ownership. */
    }
    if (new HomeOwnership(home).probe() === "available") return { state: "stopped", instanceId: target.instanceId }
    await delay(25)
  } while (performance.now() < deadline)
  throw new CliError(`shutdown of ${target.instanceId} is incomplete`, 4)
}

export async function restartDaemon(options: StartOptions): Promise<StatusResponse> {
  const home = await HomeOwnership.canonical(options.home, true)
  if (home === undefined) throw new CliError("home unavailable", 4)
  let previousInstanceId: string | null = null
  try {
    const found = await status(home, 250)
    previousInstanceId = found.instanceId
  } catch(error) {
    if (!missingEndpoint(error)) throw error
  }
  return launch(options, previousInstanceId)
}

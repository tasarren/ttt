import { parseSerializedRuntimeSettings } from "./settings.ts"
import type { SerializedRuntimeSettings } from "./settings.ts"

const CONTROL_VERSION = 1
export const CONTROL_LIMIT = 64 * 1024
export const CONTROL_TIMEOUT_MS = 5000
export const START_TIMEOUT_MS = 5000
export const STOP_TIMEOUT_MS = 10_000
export const CONNECTION_LIMIT = 128

export const DaemonState = { Starting: "starting", Ready: "ready", Unavailable: "unavailable", Draining: "draining" } as const
export type DaemonState = (typeof DaemonState)[keyof typeof DaemonState]
export const WorkerRole = { Writer: "writer", Reader: "reader" } as const
export type WorkerRole = (typeof WorkerRole)[keyof typeof WorkerRole]
export const ControlCode = {
  Invalid: "INVALID_CONTROL", Unsupported: "UNSUPPORTED_CONTROL", Stale: "STALE_INSTANCE", Busy: "BUSY", Internal: "INTERNAL",
} as const
export type ControlCode = (typeof ControlCode)[keyof typeof ControlCode]
export const UnavailableCode = {
  Starting: "STARTING", Migration: "MIGRATION_REQUIRED", Restore: "RESTORE_REQUIRED", Newer: "STORE_NEWER", Unknown: "STORE_UNKNOWN",
} as const
export type UnavailableCode = (typeof UnavailableCode)[keyof typeof UnavailableCode]

export type ApplicationState =
  | { kind: "ready"; incarnation: string; schemaVersion: number; schemaDigest: string }
  | { kind: "unavailable"; code: UnavailableCode }
export type ControlRequest = { v: 1; callId: string } & ({ op: "status" } | { op: "config" } | { op: "stop"; instanceId: string })
export type StatusResponse = {
  v: 1; callId: string; kind: "status"; home: string; instanceId: string; packageVersion: string; configRevision: string
  control: { min: number; max: number }; api: { min: number; max: number }; state: DaemonState; application: ApplicationState
}
export type ConfigResponse = {
  v: 1; callId: string; kind: "config"; home: string; instanceId: string; configRevision: string
  file: string | null; settings: SerializedRuntimeSettings
}
export type ControlResponse = StatusResponse
  | ConfigResponse
  | { v: 1; callId: string; kind: "stop"; instanceId: string; state: "draining" }
  | { v: 1; callId: string | null; kind: "error"; code: ControlCode; instanceId: string }
export type ActivationMessage = { kind: "prepared" | "grant"; instanceId: string }
export type StartupError = { kind: "error"; instanceId: string; message: string; exitCode: number }
export type WorkerInput = { role: WorkerRole; path: string; configRevision: string }
export type WorkerMessage =
  | { kind: "ready"; role: WorkerRole; incarnation: string; schemaVersion: number; schemaDigest: string }
  | { kind: "closed" }
  | { kind: "fatal"; code: string; message: string }
  | JobDone
  | Delivered

// Application transport (messaging API version 1). Selected starting limits from SPEC's resource table.
export const API_VERSION = 1
export const CONNECTION_JOB_LIMIT = 8
export const CONNECTION_INPUT_LIMIT = 16 * 1024 * 1024
export const GLOBAL_JOB_LIMIT = 128
export const GLOBAL_INPUT_LIMIT = 64 * 1024 * 1024
/** Total buffered output per socket: one whole 8 MiB result plus that socket's 64 KiB control/rejection reply slot. */
export const SOCKET_OUTPUT_LIMIT = 8 * 1024 * 1024 + CONTROL_LIMIT
/** Total buffered output for all sockets, reply slots included: 128 × 64 KiB control headroom, 56 MiB application. */
export const GLOBAL_OUTPUT_LIMIT = 64 * 1024 * 1024
export const CHUNK_FRAME_LIMIT = 128 * 1024
export const PROGRESS_TIMEOUT_MS = 5000
export const TransportCode = { Unavailable: "APPLICATION_UNAVAILABLE", Draining: "DRAINING", Internal: "INTERNAL" } as const
export type TransportCode = (typeof TransportCode)[keyof typeof TransportCode]

type BodySummary = { messageId: string; bytes: number; sha256: string }
export type StreamHeader = { callId: string; requestId: string | null; incarnation: string; streamId: string }
/** Worker-built stream continuation. The main thread schedules one bounded chunk job at a time, then writes `end`. */
export type StreamPlan = { header: StreamHeader; bodies: BodySummary[]; end: string }
/** Longest single `watch` park; a longer wait parks again. It holds a connection job slot, never a worker. */
export const WATCH_LIMIT_MS = 60_000
/** Daemon-stamped connection evidence for one mutation or query: the caller's socket ID and every socket live at dispatch. */
type SocketStamp = { socket: string; live: string[] }
export type WorkerJob =
  | { kind: "job"; jobId: number; type: "execute" | "query"; callId: string; value: unknown; stamp: SocketStamp }
  | { kind: "job"; jobId: number; type: "lookup"; callId: string; value: unknown }
  | { kind: "job"; jobId: number; type: "records"; callId: string; value: unknown }
  | { kind: "job"; jobId: number; type: "chunk"; header: StreamHeader; body: BodySummary; offset: number }
export type JobDone = { kind: "done"; jobId: number; frame: string; stream: StreamPlan | null }
/** Daemon-internal active-delivery work for the writer; never admitted from a socket. */
export type DeliveryCommand = { kind: "delivery"; id: number; value: unknown; stamp: SocketStamp }
type Delivered = { kind: "delivered"; id: number; result: unknown; error: string | null }

export class ControlError extends Error {
  readonly code: ControlCode
  readonly callId: string | null
  constructor(code: ControlCode, callId: string | null = null) {
    super(code)
    this.name = "ControlError"
    this.code = code
    this.callId = callId
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ControlError(ControlCode.Invalid)
  return value as Record<string, unknown>
}
function fields(value: Record<string, unknown>, names: readonly string[]): void {
  if (Object.keys(value).length !== names.length || names.some((key) => !Object.hasOwn(value, key))) {
    throw new ControlError(ControlCode.Invalid, isUuid(value["callId"]) ? value["callId"] : null)
  }
}
function decode(bytes: Uint8Array): unknown {
  if (bytes.byteLength + 1 > CONTROL_LIMIT) throw new ControlError(ControlCode.Invalid)
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown } catch {
    throw new ControlError(ControlCode.Invalid)
  }
}
export function parseControlRequest(bytes: Uint8Array): ControlRequest {
  const raw = object(decode(bytes))
  const callId = isUuid(raw["callId"]) ? raw["callId"] : null
  if (raw["v"] !== CONTROL_VERSION) throw new ControlError(ControlCode.Unsupported, callId)
  if (callId === null) throw new ControlError(ControlCode.Invalid)
  if (raw["op"] === "status") {
    fields(raw, ["v", "callId", "op"])
    return { v: 1, callId, op: "status" }
  }
  if (raw["op"] === "config") {
    fields(raw, ["v", "callId", "op"])
    return { v: 1, callId, op: "config" }
  }
  if (raw["op"] === "stop" && isUuid(raw["instanceId"])) {
    fields(raw, ["v", "callId", "op", "instanceId"])
    return { v: 1, callId, op: "stop", instanceId: raw["instanceId"] }
  }
  throw new ControlError(ControlCode.Invalid, callId)
}
export function encodeControlResponse(value: ControlResponse): Buffer {
  const frame = Buffer.from(`${JSON.stringify(value)}\n`)
  if (frame.length > CONTROL_LIMIT) throw new ControlError(ControlCode.Invalid)
  return frame
}
export function parseControlResponse(bytes: Uint8Array, callId: string): ControlResponse {
  const raw = object(decode(bytes))
  if (raw["v"] !== 1 || raw["callId"] !== callId || !isUuid(raw["instanceId"])) throw new ControlError(ControlCode.Invalid)
  const instanceId = raw["instanceId"]
  switch (raw["kind"]) {
    case "error": {
      fields(raw, ["v", "callId", "kind", "code", "instanceId"])
      const code = raw["code"]
      if (typeof code !== "string" || !Object.values(ControlCode).some((known) => known === code)) throw new ControlError(ControlCode.Invalid)
      return { v: 1, callId, kind: "error", code: code as ControlCode, instanceId }
    }
    case "stop":
      fields(raw, ["v", "callId", "kind", "instanceId", "state"])
      if (raw["state"] !== DaemonState.Draining) throw new ControlError(ControlCode.Invalid)
      return { v: 1, callId, kind: "stop", instanceId, state: DaemonState.Draining }
    case "status": {
      fields(raw, ["v", "callId", "kind", "home", "instanceId", "packageVersion", "configRevision", "control", "api", "state", "application"])
      if (typeof raw["home"] !== "string" || !raw["home"].isWellFormed() || !raw["home"].startsWith("/")
        || typeof raw["packageVersion"] !== "string" || !raw["packageVersion"].isWellFormed()
        || typeof raw["configRevision"] !== "string" || !/^[0-9a-f]{64}$/.test(raw["configRevision"])) throw new ControlError(ControlCode.Invalid)
      const ranges: { min: number; max: number }[] = []
      for (const range of [raw["control"], raw["api"]]) {
        const parsed = object(range)
        fields(parsed, ["min", "max"])
        const min = parsed["min"], max = parsed["max"]
        if (typeof min !== "number" || typeof max !== "number" || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)
          || min < 1 || max < min) throw new ControlError(ControlCode.Invalid)
        ranges.push({ min, max })
      }
      const control = ranges[0]!, api = ranges[1]!
      if (control.min > CONTROL_VERSION || control.max < CONTROL_VERSION) throw new ControlError(ControlCode.Unsupported)
      const state = raw["state"]
      if (!Object.values(DaemonState).some((known) => known === state)) throw new ControlError(ControlCode.Invalid)
      const app = object(raw["application"])
      let application: ApplicationState
      if (app["kind"] === "ready") {
        fields(app, ["kind", "incarnation", "schemaVersion", "schemaDigest"])
        if (!isUuid(app["incarnation"]) || !Number.isSafeInteger(app["schemaVersion"]) || Number(app["schemaVersion"]) < 1
          || typeof app["schemaDigest"] !== "string" || !/^[0-9a-f]{64}$/.test(app["schemaDigest"])) throw new ControlError(ControlCode.Invalid)
        application = { kind: "ready", incarnation: app["incarnation"], schemaVersion: Number(app["schemaVersion"]), schemaDigest: app["schemaDigest"] }
      } else {
        fields(app, ["kind", "code"])
        if (app["kind"] !== "unavailable" || !Object.values(UnavailableCode).some((known) => known === app["code"])) throw new ControlError(ControlCode.Invalid)
        application = { kind: "unavailable", code: app["code"] as UnavailableCode }
      }
      return { v: 1, callId, kind: "status", home: raw["home"], instanceId, packageVersion: raw["packageVersion"], configRevision: raw["configRevision"],
        control, api, state: state as DaemonState, application }
    }
    case "config": {
      fields(raw, ["v", "callId", "kind", "home", "instanceId", "configRevision", "file", "settings"])
      if (typeof raw["home"] !== "string" || !raw["home"].isWellFormed() || !raw["home"].startsWith("/")
        || typeof raw["configRevision"] !== "string" || !/^[0-9a-f]{64}$/.test(raw["configRevision"])
        || raw["file"] !== null && (typeof raw["file"] !== "string" || !raw["file"].isWellFormed())) throw new ControlError(ControlCode.Invalid)
      let settings: SerializedRuntimeSettings
      try { settings = parseSerializedRuntimeSettings(raw["settings"]) } catch { throw new ControlError(ControlCode.Invalid) }
      return { v: 1, callId, kind: "config", home: raw["home"], instanceId, configRevision: raw["configRevision"], file: raw["file"], settings }
    }
    default: throw new ControlError(ControlCode.Invalid)
  }
}

export function isActivation(value: unknown, kind: ActivationMessage["kind"], instanceId: string): value is ActivationMessage {
  if (typeof value !== "object" || value === null) return false
  const raw = value as Record<string, unknown>
  return Object.keys(raw).length === 2 && raw["kind"] === kind && raw["instanceId"] === instanceId
}

export function isStartupError(value: unknown, instanceId: string): value is StartupError {
  if (typeof value !== "object" || value === null) return false
  const raw = value as Record<string, unknown>
  return Object.keys(raw).length === 4 && raw["kind"] === "error" && raw["instanceId"] === instanceId
    && typeof raw["message"] === "string" && typeof raw["exitCode"] === "number" && Number.isSafeInteger(raw["exitCode"])
}

export function parseWorkerInput(value: unknown): WorkerInput {
  const raw = object(value)
  fields(raw, ["role", "path", "configRevision"])
  if ((raw["role"] !== WorkerRole.Writer && raw["role"] !== WorkerRole.Reader)
    || typeof raw["path"] !== "string" || !raw["path"].startsWith("/")
    || typeof raw["configRevision"] !== "string" || !/^[0-9a-f]{64}$/.test(raw["configRevision"])) throw new ControlError(ControlCode.Invalid)
  return { role: raw["role"], path: raw["path"], configRevision: raw["configRevision"] }
}

export function parseWorkerMessage(value: unknown): WorkerMessage {
  const raw = object(value)
  switch (raw["kind"]) {
    case "closed":
      fields(raw, ["kind"])
      return { kind: "closed" }
    case "done": {
      fields(raw, ["kind", "jobId", "frame", "stream"])
      const stream = raw["stream"]
      if (!Number.isSafeInteger(raw["jobId"]) || typeof raw["frame"] !== "string"
        || stream !== null && (typeof stream !== "object" || Array.isArray(stream))) throw new ControlError(ControlCode.Invalid)
      // The stream plan comes from our own worker module; its shape is fixed by `StreamPlan`.
      return { kind: "done", jobId: Number(raw["jobId"]), frame: raw["frame"], stream: stream as StreamPlan | null }
    }
    case "delivered":
      fields(raw, ["kind", "id", "result", "error"])
      if (!Number.isSafeInteger(raw["id"]) || raw["error"] !== null && typeof raw["error"] !== "string") throw new ControlError(ControlCode.Invalid)
      // The result comes from our own writer module; its shape is fixed by `DeliveryResult`.
      return { kind: "delivered", id: Number(raw["id"]), result: raw["result"], error: raw["error"] }
    case "fatal":
      fields(raw, ["kind", "code", "message"])
      if (typeof raw["code"] !== "string" || typeof raw["message"] !== "string") throw new ControlError(ControlCode.Invalid)
      return { kind: "fatal", code: raw["code"], message: raw["message"] }
    case "ready":
      fields(raw, ["kind", "role", "incarnation", "schemaVersion", "schemaDigest"])
      if ((raw["role"] !== WorkerRole.Writer && raw["role"] !== WorkerRole.Reader) || !isUuid(raw["incarnation"])
        || !Number.isSafeInteger(raw["schemaVersion"]) || Number(raw["schemaVersion"]) < 1
        || typeof raw["schemaDigest"] !== "string" || !/^[0-9a-f]{64}$/.test(raw["schemaDigest"])) throw new ControlError(ControlCode.Invalid)
      return { kind: "ready", role: raw["role"], incarnation: raw["incarnation"], schemaVersion: Number(raw["schemaVersion"]), schemaDigest: raw["schemaDigest"] }
    default: throw new ControlError(ControlCode.Invalid)
  }
}

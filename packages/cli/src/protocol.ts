export const CONTROL_VERSION = 1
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
export type ControlRequest = { v: 1; callId: string } & ({ op: "status" } | { op: "stop"; instanceId: string })
export type StatusResponse = {
  v: 1; callId: string; kind: "status"; home: string; instanceId: string; packageVersion: string; configRevision: string
  control: { min: number; max: number }; api: { min: number; max: number }; state: DaemonState; application: ApplicationState
}
export type ControlResponse = StatusResponse
  | { v: 1; callId: string; kind: "stop"; instanceId: string; state: "draining" }
  | { v: 1; callId: string | null; kind: "error"; code: ControlCode; instanceId: string }
export type ActivationMessage = { kind: "prepared" | "grant"; instanceId: string }
export type WorkerInput = { role: WorkerRole; path: string; configRevision: string }
export type WorkerMessage =
  | { kind: "ready"; role: WorkerRole; incarnation: string; schemaVersion: number; schemaDigest: string }
  | { kind: "closed" }
  | { kind: "fatal"; code: string; message: string }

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
    default: throw new ControlError(ControlCode.Invalid)
  }
}

export function isActivation(value: unknown, kind: ActivationMessage["kind"], instanceId: string): value is ActivationMessage {
  if (typeof value !== "object" || value === null) return false
  const raw = value as Record<string, unknown>
  return Object.keys(raw).length === 2 && raw["kind"] === kind && raw["instanceId"] === instanceId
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

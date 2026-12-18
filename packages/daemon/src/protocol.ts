import { z } from "zod"

import {
  ControlCode,
  ControlCodeSchema,
  ControlOp,
  DaemonState,
  DaemonStateSchema,
  TransportCode,
  UnavailableCode,
  UnavailableCodeSchema,
  WorkerRole,
  WorkerRoleSchema,
} from "@ttt/core"
import type {
  ApplicationState,
  ConfigResponse,
  ControlRequest,
  ControlResponse,
  SerializedRuntimeSettings,
  StatusResponse,
} from "@ttt/core"
import { parseSerializedRuntimeSettings } from "./settings.ts"

const CONTROL_VERSION = 1
export const CONTROL_LIMIT = 64 * 1024
export const CONTROL_TIMEOUT_MS = 5000
export const START_TIMEOUT_MS = 5000
export const STOP_TIMEOUT_MS = 10_000
export const CONNECTION_LIMIT = 128

export { ControlCode, ControlOp, DaemonState, TransportCode, UnavailableCode, WorkerRole }
export type { ApplicationState, ConfigResponse, ControlRequest, ControlResponse, StatusResponse }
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

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && STRICT_UUID_RE.test(value)
}

const StrictUuidSchema = z.string().regex(STRICT_UUID_RE)
const DigestHexSchema = z.string().regex(SHA256_HEX_RE)
const WellFormedStringSchema = z.string().refine((text) => text.isWellFormed())
const AbsolutePathSchema = WellFormedStringSchema.refine((text) => text.startsWith("/"))
const SafeIntSchema = z.number().refine((num) => Number.isSafeInteger(num))
const PositiveSafeIntSchema = SafeIntSchema.refine((num) => num >= 1)

const ProtocolRangeSchema = z
  .strictObject({
    min: PositiveSafeIntSchema,
    max: PositiveSafeIntSchema,
  })
  .refine((range) => range.max >= range.min)

const ControlRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ v: z.literal(CONTROL_VERSION), callId: StrictUuidSchema, op: z.literal(ControlOp.Status) }),
  z.strictObject({ v: z.literal(CONTROL_VERSION), callId: StrictUuidSchema, op: z.literal(ControlOp.Config) }),
  z.strictObject({
    v: z.literal(CONTROL_VERSION),
    callId: StrictUuidSchema,
    op: z.literal(ControlOp.Stop),
    instanceId: StrictUuidSchema,
  }),
])

const ApplicationStateSchema: z.ZodType<ApplicationState> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ready"),
    incarnation: StrictUuidSchema,
    schemaVersion: PositiveSafeIntSchema,
    schemaDigest: DigestHexSchema,
  }),
  z.strictObject({
    kind: z.literal("unavailable"),
    code: UnavailableCodeSchema,
  }),
])

const ErrorResponseSchema = z.strictObject({
  v: z.literal(1),
  callId: StrictUuidSchema,
  kind: z.literal("error"),
  code: ControlCodeSchema,
  instanceId: StrictUuidSchema,
})

const StopResponseSchema = z.strictObject({
  v: z.literal(1),
  callId: StrictUuidSchema,
  kind: z.literal("stop"),
  instanceId: StrictUuidSchema,
  state: z.literal(DaemonState.Draining),
})

const StatusResponseSchema = z.strictObject({
  v: z.literal(1),
  callId: StrictUuidSchema,
  kind: z.literal("status"),
  home: AbsolutePathSchema,
  instanceId: StrictUuidSchema,
  packageVersion: WellFormedStringSchema,
  configRevision: DigestHexSchema,
  control: ProtocolRangeSchema,
  api: ProtocolRangeSchema,
  state: DaemonStateSchema,
  application: ApplicationStateSchema,
})

const ConfigResponseSchema = z.strictObject({
  v: z.literal(1),
  callId: StrictUuidSchema,
  kind: z.literal("config"),
  home: AbsolutePathSchema,
  instanceId: StrictUuidSchema,
  configRevision: DigestHexSchema,
  file: WellFormedStringSchema.nullable(),
  settings: z.unknown(),
})

const ActivationMessageSchema = z.strictObject({
  kind: z.enum(["prepared", "grant"]),
  instanceId: z.string(),
})

const StartupErrorSchema = z.strictObject({
  kind: z.literal("error"),
  instanceId: z.string(),
  message: z.string(),
  exitCode: SafeIntSchema,
})

const WorkerInputSchema = z.strictObject({
  role: WorkerRoleSchema,
  path: z.string().refine((filePath) => filePath.startsWith("/")),
  configRevision: DigestHexSchema,
})

const WorkerMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("closed") }),
  z.strictObject({
    kind: z.literal("done"),
    jobId: SafeIntSchema,
    frame: z.string(),
    stream: z.record(z.string(), z.unknown()).nullable(),
  }),
  z.strictObject({
    kind: z.literal("delivered"),
    id: SafeIntSchema,
    result: z.unknown(),
    error: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("fatal"),
    code: z.string(),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("ready"),
    role: WorkerRoleSchema,
    incarnation: StrictUuidSchema,
    schemaVersion: PositiveSafeIntSchema,
    schemaDigest: DigestHexSchema,
  }),
])

const PlainObjectSchema = z.record(z.string(), z.unknown())

function decodeControlJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength + 1 > CONTROL_LIMIT) throw new ControlError(ControlCode.Invalid)
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown
  } catch {
    throw new ControlError(ControlCode.Invalid)
  }
}

export function parseControlRequest(bytes: Uint8Array): ControlRequest {
  const decoded = PlainObjectSchema.safeParse(decodeControlJson(bytes))
  if (!decoded.success) throw new ControlError(ControlCode.Invalid)

  const rawRequest = decoded.data
  const callId = isUuid(rawRequest["callId"]) ? rawRequest["callId"] : null
  if (rawRequest["v"] !== CONTROL_VERSION) {
    throw new ControlError(ControlCode.Unsupported, callId)
  }
  if (callId === null) {
    throw new ControlError(ControlCode.Invalid)
  }

  const parsed = ControlRequestSchema.safeParse(rawRequest)
  if (!parsed.success) {
    throw new ControlError(ControlCode.Invalid, callId)
  }
  return parsed.data
}

export function encodeControlResponse(value: ControlResponse): Buffer {
  const frame = Buffer.from(`${JSON.stringify(value)}\n`)
  if (frame.length > CONTROL_LIMIT) throw new ControlError(ControlCode.Invalid)
  return frame
}

export function parseControlResponse(bytes: Uint8Array, callId: string): ControlResponse {
  const decoded = PlainObjectSchema.safeParse(decodeControlJson(bytes))
  if (!decoded.success) throw new ControlError(ControlCode.Invalid)

  const rawResponse = decoded.data
  if (rawResponse["v"] !== 1 || rawResponse["callId"] !== callId || !isUuid(rawResponse["instanceId"])) {
    throw new ControlError(ControlCode.Invalid)
  }

  switch (rawResponse["kind"]) {
    case "error": {
      const parsed = ErrorResponseSchema.safeParse(rawResponse)
      if (!parsed.success) throw new ControlError(ControlCode.Invalid)
      return parsed.data
    }
    case "stop": {
      const parsed = StopResponseSchema.safeParse(rawResponse)
      if (!parsed.success) throw new ControlError(ControlCode.Invalid)
      return parsed.data
    }
    case "status": {
      const parsed = StatusResponseSchema.safeParse(rawResponse)
      if (!parsed.success) throw new ControlError(ControlCode.Invalid)
      if (parsed.data.control.min > CONTROL_VERSION || parsed.data.control.max < CONTROL_VERSION) {
        throw new ControlError(ControlCode.Unsupported)
      }
      return parsed.data
    }
    case "config": {
      const parsed = ConfigResponseSchema.safeParse(rawResponse)
      if (!parsed.success) throw new ControlError(ControlCode.Invalid)
      let settings: SerializedRuntimeSettings
      try {
        settings = parseSerializedRuntimeSettings(parsed.data.settings)
      } catch {
        throw new ControlError(ControlCode.Invalid)
      }
      return {
        v: 1,
        callId: parsed.data.callId,
        kind: "config",
        home: parsed.data.home,
        instanceId: parsed.data.instanceId,
        configRevision: parsed.data.configRevision,
        file: parsed.data.file,
        settings,
      }
    }
    default:
      throw new ControlError(ControlCode.Invalid)
  }
}

export function isActivation(value: unknown, kind: ActivationMessage["kind"], instanceId: string): value is ActivationMessage {
  const parsed = ActivationMessageSchema.safeParse(value)
  return parsed.success && parsed.data.kind === kind && parsed.data.instanceId === instanceId
}

export function isStartupError(value: unknown, instanceId: string): value is StartupError {
  const parsed = StartupErrorSchema.safeParse(value)
  return parsed.success && parsed.data.instanceId === instanceId
}

function parseWorkerInput(value: unknown): WorkerInput {
  const parsed = WorkerInputSchema.safeParse(value)
  if (!parsed.success) throw new ControlError(ControlCode.Invalid)
  return parsed.data
}

export function parseWorkerMessage(value: unknown): WorkerMessage {
  const parsed = WorkerMessageSchema.safeParse(value)
  if (!parsed.success) throw new ControlError(ControlCode.Invalid)
  if (parsed.data.kind === "done") {
    // The stream plan comes from our own worker module; its shape is fixed by `StreamPlan`.
    return {
      kind: "done",
      jobId: parsed.data.jobId,
      frame: parsed.data.frame,
      stream: parsed.data.stream as StreamPlan | null,
    }
  }
  return parsed.data
}

/** Cohesive protocol codec for control socket frames and worker IPC messages. */
export class ControlProtocol {
  readonly version = CONTROL_VERSION
  readonly limit = CONTROL_LIMIT

  isUuid(value: unknown): value is string {
    return isUuid(value)
  }

  parseControlRequest(bytes: Uint8Array): ControlRequest {
    return parseControlRequest(bytes)
  }

  encodeControlResponse(value: ControlResponse): Buffer {
    return encodeControlResponse(value)
  }

  parseControlResponse(bytes: Uint8Array, callId: string): ControlResponse {
    return parseControlResponse(bytes, callId)
  }

  isActivation(value: unknown, kind: ActivationMessage["kind"], instanceId: string): value is ActivationMessage {
    return isActivation(value, kind, instanceId)
  }

  isStartupError(value: unknown, instanceId: string): value is StartupError {
    return isStartupError(value, instanceId)
  }

  parseWorkerInput(value: unknown): WorkerInput {
    return parseWorkerInput(value)
  }

  parseWorkerMessage(value: unknown): WorkerMessage {
    return parseWorkerMessage(value)
  }
}

export const controlProtocol = new ControlProtocol()

import { createHash } from "node:crypto"

import { parseTree, printParseErrorCode } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"
import { z } from "zod"
import {
  CliError,
  assertName,
  canonicalJson,
  checkName,
} from "@ttt/core"
import type {
  ConfigSectionParser,
  HarnessSettings,
  RemoteSettings,
  ResolvedHarness,
  RuntimeSettings,
  SerializedHarness,
  SerializedRuntimeSettings,
  Settings,
  TmuxTimingOptions,
} from "@ttt/core"

export type { RuntimeSettings, SerializedRuntimeSettings, Settings }

/** Node timers clamp delays above 2^31-1 ms; second-valued settings stay below that once multiplied. */
export const MAX_TIMER_MS = 2 ** 31 - 1
export const MAX_SECONDS = Math.floor(MAX_TIMER_MS / 1000)

export const DEFAULT_TMUX_TIMING: TmuxTimingOptions = {
  inputSettleMs: 800,
  postPasteMs: 500,
  enterPresses: 3,
  postSendMs: 300,
}

/** Retired timing keys (turn-end delivery replaced them); old files keep them, so they parse and do nothing. */
export const DEPRECATED_KEYS = ["notifySeconds", "notifyOverrides", "notifyCooldownSeconds", "notifyCooldownOverrides"] as const

/** Every top-level key the parser accepts; `$schema` lets an editor find config.schema.json. */
export const ROOT_KEYS = ["$schema", ...DEPRECATED_KEYS, "readMax", "staleMinutes", "wait", "capture", "tmux", "harnesses", "wake", "remote"]
export const SECTION_KEYS = {
  wait: ["seconds", "maxSeconds", "maxIdle"],
  capture: ["lines", "maxLines"],
  tmux: ["enabled", "inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"],
  wake: ["enabled", "warnSeconds"],
  remote: ["enabled", "host", "port", "token", "tls"],
}

export const PlainObjectSchema = z.record(z.string(), z.unknown())

const SafeIntSchema = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.number().refine((value) => Number.isSafeInteger(value) && value >= min && value <= max)

const WaitConfigSchema = z.strictObject({
  seconds: SafeIntSchema(1, MAX_SECONDS).optional(),
  maxSeconds: SafeIntSchema(1, MAX_SECONDS).optional(),
  maxIdle: SafeIntSchema(1).optional(),
})

const CaptureConfigSchema = z.strictObject({
  lines: SafeIntSchema(1).optional(),
  maxLines: SafeIntSchema(1).optional(),
})

const WakeConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  warnSeconds: SafeIntSchema(10, 86_400).optional(),
})

const RemoteTlsSchema = z.strictObject({
  cert: z.string().min(1),
  key: z.string().min(1),
})

const RemoteSectionSchema = z.strictObject({
  enabled: z.boolean().optional(),
  host: z.string().refine((host) => host.trim() !== "").optional(),
  port: z.number().refine((port) => Number.isSafeInteger(port) && port >= 0 && port <= 65535).optional(),
  token: z.string().refine((token) => token.trim() !== "").optional(),
  tls: RemoteTlsSchema.optional(),
})

const TmuxEnabledSchema = z.union([z.boolean(), z.literal("auto")])

const TmuxConfigSchema = z.strictObject({
  enabled: TmuxEnabledSchema.optional(),
  inputSettleMs: SafeIntSchema(0, MAX_TIMER_MS).optional(),
  postPasteMs: SafeIntSchema(0, MAX_TIMER_MS).optional(),
  enterPresses: SafeIntSchema(0).optional(),
  postSendMs: SafeIntSchema(0, MAX_TIMER_MS).optional(),
  badges: z.boolean().optional(),
})

const SerializedPatternSchema = z.strictObject({
  source: z.string(),
  flags: z.string(),
})

const SerializedHarnessSchema = z.strictObject({
  name: z.string(),
  bin: z.string().min(1),
  ready: SerializedPatternSchema,
  limited: SerializedPatternSchema.optional(),
  note: z.string().optional(),
})

const EMPTY_HARNESS_SETTINGS: HarnessSettings = { declared: {}, source: "shipped" }

export function defaultRuntimeSettings(): RuntimeSettings {
  return {
    readMax: 10,
    staleMinutes: 15,
    wait: { seconds: 120, maxSeconds: 300, maxIdle: 5 },
    capture: { lines: 40, maxLines: 500 },
    tmux: { ...DEFAULT_TMUX_TIMING, enabled: "auto", badges: true },
    harnesses: EMPTY_HARNESS_SETTINGS,
    wake: { enabled: true, warnSeconds: 300 },
  }
}

export function serializeRuntimeSettings(settings: RuntimeSettings): SerializedRuntimeSettings {
  const declared: Record<string, SerializedHarness> = {}
  for (const [name, preset] of Object.entries(settings.harnesses.declared)) {
    declared[name] = {
      name: preset.name,
      bin: preset.bin,
      ready: { source: preset.ready.source, flags: preset.ready.flags },
      ...(preset.limited === undefined ? {} : { limited: { source: preset.limited.source, flags: preset.limited.flags } }),
      ...(preset.note === undefined ? {} : { note: preset.note }),
    }
  }
  return {
    readMax: settings.readMax,
    staleMinutes: settings.staleMinutes,
    wait: { ...settings.wait },
    capture: { ...settings.capture },
    tmux: { ...settings.tmux },
    harnesses: { declared, defaultName: settings.harnesses.defaultName ?? null, source: settings.harnesses.source },
    wake: { ...settings.wake },
    ...(settings.remote === undefined
      ? {}
      : {
        remote: {
          ...settings.remote,
          ...(settings.remote.tls === undefined ? {} : { tls: { ...settings.remote.tls } }),
        },
      }),
  }
}

function assertJsonSerializable(value: unknown, sectionName: string, file: string): void {
  if (value === undefined) {
    throw new CliError(`${file}: config parser for "${sectionName}" returned non-JSON-serializable data`, 2)
  }
  try {
    JSON.stringify(value)
  } catch {
    throw new CliError(`${file}: config parser for "${sectionName}" returned non-JSON-serializable data`, 2)
  }
}

function formatZodIssue(error: z.ZodError, file: string, prefix: string, exitCode: number): never {
  const issue = error.issues[0]
  if (issue?.code === "unrecognized_keys") {
    const unknownKey = issue.keys[0] ?? ""
    throw new CliError(`${file}: unknown setting "${prefix}.${unknownKey}"`, exitCode)
  }
  const field = issue?.path[0]
  const path = typeof field === "string" ? `${prefix}.${field}` : prefix
  throw new CliError(`${file}: invalid setting "${path}"`, exitCode)
}

function parseRemoteSection(raw: unknown, file: string, exitCode: number): RemoteSettings | undefined {
  if (raw === undefined) return undefined
  const parsed = RemoteSectionSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    if (issue?.code === "unrecognized_keys") {
      throw new CliError(`${file}: unknown setting "remote.${issue.keys[0] ?? ""}"`, exitCode)
    }
    const field = issue?.path[0]
    if (field === "enabled") throw new CliError(`${file}: remote.enabled must be true or false`, exitCode)
    if (field === "host") throw new CliError(`${file}: remote.host must be a non-empty string`, exitCode)
    if (field === "port") throw new CliError(`${file}: remote.port must be an integer from 0 to 65535`, exitCode)
    if (field === "token") throw new CliError(`${file}: remote.token must be a non-empty string`, exitCode)
    if (field === "tls") throw new CliError(`${file}: remote.tls must specify non-empty cert and key paths`, exitCode)
    throw new CliError(`${file}: invalid remote settings`, exitCode)
  }

  const enabled = parsed.data.enabled ?? false
  const host = parsed.data.host ?? "127.0.0.1"
  const port = parsed.data.port ?? 0
  const token = parsed.data.token
  if (enabled && token === undefined) {
    throw new CliError(`${file}: remote.token is required when remote.enabled is true`, exitCode)
  }
  return {
    enabled,
    host,
    port,
    ...(token === undefined ? {} : { token }),
    ...(parsed.data.tls === undefined ? {} : { tls: parsed.data.tls }),
  }
}

function parseTmuxSection(raw: unknown, fallback: RuntimeSettings["tmux"], file: string, exitCode: number): RuntimeSettings["tmux"] {
  if (raw === undefined) return { ...fallback }
  const parsed = TmuxConfigSchema.safeParse(raw)
  if (!parsed.success) formatZodIssue(parsed.error, file, "tmux", exitCode)
  const pacing: RuntimeSettings["tmux"] = {
    enabled: parsed.data.enabled ?? fallback.enabled,
    inputSettleMs: parsed.data.inputSettleMs ?? fallback.inputSettleMs,
    postPasteMs: parsed.data.postPasteMs ?? fallback.postPasteMs,
    enterPresses: parsed.data.enterPresses ?? fallback.enterPresses,
    postSendMs: parsed.data.postSendMs ?? fallback.postSendMs,
    badges: parsed.data.badges ?? fallback.badges,
  }
  // One delivery sleeps settle + postPaste per press + postSend; callers add a 2 s deadline margin.
  const deliveryMs = pacing.inputSettleMs + pacing.postPasteMs * Math.max(1, pacing.enterPresses) + pacing.postSendMs + 2000
  if (!Number.isSafeInteger(deliveryMs)) {
    throw new CliError(
      `${file}: tmux pacing inputSettleMs + postPasteMs * enterPresses + postSendMs must be at most ${Number.MAX_SAFE_INTEGER - 2000} ms`,
      exitCode,
    )
  }
  return pacing
}

function parseSerializedHarnesses(raw: unknown, file: string): SerializedRuntimeSettings["harnesses"] {
  const harnesses = section(raw, file, "harnesses", ["declared", "defaultName", "source"])
  const declaredParsed = PlainObjectSchema.safeParse(harnesses["declared"])
  if (!declaredParsed.success) throw new CliError(`${file}: harnesses.declared must be an object`, 4)

  const declared: Record<string, SerializedHarness> = {}
  for (const [name, entry] of Object.entries(declaredParsed.data)) {
    checkName(() => { assertName(name, "harness name") }, file)
    const parsedEntry = SerializedHarnessSchema.safeParse(entry)
    if (!parsedEntry.success || parsedEntry.data.name !== name) {
      throw new CliError(`${file}: invalid harness ${name}`, 4)
    }
    const item = parsedEntry.data
    new RegExp(item.ready.source, item.ready.flags)
    if (item.limited !== undefined) new RegExp(item.limited.source, item.limited.flags)
    declared[name] = {
      name,
      bin: item.bin,
      ready: item.ready,
      ...(item.limited === undefined ? {} : { limited: item.limited }),
      ...(item.note === undefined ? {} : { note: item.note }),
    }
  }
  const defaultName = harnesses["defaultName"]
  if (defaultName !== null && (typeof defaultName !== "string" || !Object.keys(declared).includes(defaultName))) {
    throw new CliError(`${file}: invalid harnesses.defaultName`, 4)
  }
  if (typeof harnesses["source"] !== "string") throw new CliError(`${file}: invalid harnesses.source`, 4)
  return { declared, defaultName, source: harnesses["source"] }
}

/** Strict validation for a daemon `op: "config"` snapshot received over the control socket. */
export function parseSerializedRuntimeSettings(raw: unknown): SerializedRuntimeSettings {
  const file = "daemon config response"
  const root = section(raw, file, "settings", ROOT_KEYS)
  const wait = section(root["wait"], file, "wait", SECTION_KEYS.wait)
  const capture = section(root["capture"], file, "capture", SECTION_KEYS.capture)
  const wake = section(root["wake"], file, "wake", SECTION_KEYS.wake)
  const remote = parseRemoteSection(root["remote"], file, 4)

  const parsedWait = WaitConfigSchema.safeParse(wait)
  if (!parsedWait.success) formatZodIssue(parsedWait.error, file, "wait", 4)
  const parsedCapture = CaptureConfigSchema.safeParse(capture)
  if (!parsedCapture.success) formatZodIssue(parsedCapture.error, file, "capture", 4)
  const parsedWake = WakeConfigSchema.safeParse(wake)
  if (!parsedWake.success) formatZodIssue(parsedWake.error, file, "wake", 4)

  const reqInt = (value: unknown, path: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new CliError(`${file}: ${path} must be an integer from ${min} to ${max}`, 4)
    }
    return value
  }
  const reqBool = (value: unknown, path: string): boolean => {
    if (typeof value !== "boolean") throw new CliError(`${file}: ${path} must be true or false`, 4)
    return value
  }

  return {
    readMax: reqInt(root["readMax"], "readMax", 1, 1000),
    staleMinutes: reqInt(root["staleMinutes"], "staleMinutes", 0, MAX_SECONDS),
    wait: {
      seconds: reqInt(parsedWait.data.seconds, "wait.seconds", 1, MAX_SECONDS),
      maxSeconds: reqInt(parsedWait.data.maxSeconds, "wait.maxSeconds", 1, MAX_SECONDS),
      maxIdle: reqInt(parsedWait.data.maxIdle, "wait.maxIdle", 1),
    },
    capture: {
      lines: reqInt(parsedCapture.data.lines, "capture.lines", 1),
      maxLines: reqInt(parsedCapture.data.maxLines, "capture.maxLines", 1),
    },
    tmux: parseTmuxSection(root["tmux"], defaultRuntimeSettings().tmux, file, 4),
    harnesses: parseSerializedHarnesses(root["harnesses"], file),
    wake: {
      enabled: reqBool(parsedWake.data.enabled, "wake.enabled"),
      warnSeconds: reqInt(parsedWake.data.warnSeconds, "wake.warnSeconds", 10, 86_400),
    },
    ...(remote === undefined ? {} : { remote }),
  }
}

export function deserializeRuntimeSettings(raw: SerializedRuntimeSettings): RuntimeSettings {
  const declared: Record<string, ResolvedHarness> = {}
  for (const [name, preset] of Object.entries(raw.harnesses.declared)) {
    declared[name] = {
      name: preset.name,
      bin: preset.bin,
      ready: new RegExp(preset.ready.source, preset.ready.flags),
      ...(preset.limited === undefined ? {} : { limited: new RegExp(preset.limited.source, preset.limited.flags) }),
      ...(preset.note === undefined ? {} : { note: preset.note }),
    }
  }
  return {
    readMax: raw.readMax,
    staleMinutes: raw.staleMinutes,
    wait: { ...raw.wait },
    capture: { ...raw.capture },
    tmux: { ...raw.tmux },
    harnesses: {
      declared,
      ...(raw.harnesses.defaultName === null ? {} : { defaultName: raw.harnesses.defaultName }),
      source: raw.harnesses.source,
    },
    wake: { ...raw.wake },
    ...(raw.remote === undefined
      ? {}
      : {
        remote: {
          ...raw.remote,
          ...(raw.remote.tls === undefined ? {} : { tls: { ...raw.remote.tls } }),
        },
      }),
  }
}

export function configRevisionOf(serialized: SerializedRuntimeSettings): string {
  const declared = Object.fromEntries(
    Object.entries(serialized.harnesses.declared).map(([name, preset]) => [
      name,
      { bin: preset.bin, ready: preset.ready, limited: preset.limited ?? null },
    ]),
  )
  const effective = {
    readMax: serialized.readMax,
    staleMinutes: serialized.staleMinutes,
    wait: serialized.wait,
    capture: serialized.capture,
    tmux: serialized.tmux,
    wake: serialized.wake,
    harnesses: { declared, defaultName: serialized.harnesses.defaultName },
  }
  return createHash("sha256").update(canonicalJson(effective)).digest("hex")
}

/** Materialize a jsonc-parser AST into null-prototype objects so legal keys like `__proto__` and `constructor` stay own properties. */
export function jsoncValue(node: Node | undefined): unknown {
  if (node === undefined) return undefined
  if (node.type === "array") return (node.children ?? []).map(jsoncValue)
  if (node.type !== "object") return node.value
  const out = Object.create(null) as Record<string, unknown>
  for (const prop of node.children ?? []) {
    if (prop.children?.[0] !== undefined && prop.children[1] !== undefined) {
      out[String(prop.children[0].value)] = jsoncValue(prop.children[1])
    }
  }
  return out
}

export function parseJsonc(file: string, text: string): unknown {
  const errors: ParseError[] = []
  const raw: unknown = jsoncValue(parseTree(text, errors, { allowTrailingComma: true }))
  if (errors[0]) throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  return raw
}

export function readPath(raw: unknown, path: string[]): unknown {
  let value = raw
  for (const step of path) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    value = (value as Record<string, unknown>)[step]
  }
  return value
}

function section(value: unknown, file: string, path: string, known: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  const parsed = PlainObjectSchema.safeParse(value)
  if (!parsed.success) {
    throw new CliError(`${file}: ${path} must be an object`, 2)
  }
  const unknown = Object.keys(parsed.data).find((key) => !known.includes(key))
  if (unknown) throw new CliError(`${file}: unknown setting "${path === "settings" ? "" : `${path}.`}${unknown}"`, 2)
  return parsed.data
}

function parseIntSetting(value: unknown, file: string, path: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliError(`${file}: ${path} must be an integer from ${min} to ${max}`, 2)
  }
  return value
}

function toRegExp(value: unknown): RegExp {
  if (value instanceof RegExp) return value
  const pattern = value as { source: string; flags: string }
  return new RegExp(pattern.source, pattern.flags)
}

function hydrateHarnessSlice(raw: unknown): HarnessSettings {
  if (!isHarnessSettings(raw)) return EMPTY_HARNESS_SETTINGS
  const declared: Record<string, ResolvedHarness> = {}
  for (const [name, entry] of Object.entries(raw.declared)) {
    const ready = toRegExp(entry.ready)
    const limited = entry.limited === undefined ? undefined : toRegExp(entry.limited)
    declared[name] = {
      name: entry.name,
      bin: entry.bin,
      ready,
      ...(limited === undefined ? {} : { limited }),
      ...(entry.note === undefined ? {} : { note: entry.note }),
    }
  }
  return {
    declared,
    ...(raw.defaultName === undefined ? {} : { defaultName: raw.defaultName }),
    source: raw.source,
  }
}

function isHarnessSettings(value: unknown): value is HarnessSettings {
  return typeof value === "object" && value !== null && "declared" in value && "source" in value
}

export function applySettings(
  defaults: RuntimeSettings,
  file: string,
  text: string,
  parsers?: ReadonlyMap<string, ConfigSectionParser>,
): { settings: RuntimeSettings; moduleSlices: Record<string, unknown> } {
  const allowedKeys = parsers === undefined ? ROOT_KEYS : [...new Set([...ROOT_KEYS, ...parsers.keys()])]
  const root = section(parseJsonc(file, text), file, "settings", allowedKeys)
  if (root["$schema"] !== undefined && typeof root["$schema"] !== "string") {
    throw new CliError(`${file}: $schema must be a string`, 2)
  }

  const waitRaw = section(root["wait"], file, "wait", SECTION_KEYS.wait)
  const captureRaw = section(root["capture"], file, "capture", SECTION_KEYS.capture)
  const wakeRaw = section(root["wake"], file, "wake", SECTION_KEYS.wake)

  const parsedWait = WaitConfigSchema.safeParse(waitRaw)
  if (!parsedWait.success) formatZodIssue(parsedWait.error, file, "wait", 2)
  const parsedCapture = CaptureConfigSchema.safeParse(captureRaw)
  if (!parsedCapture.success) formatZodIssue(parsedCapture.error, file, "capture", 2)
  const parsedWake = WakeConfigSchema.safeParse(wakeRaw)
  if (!parsedWake.success) formatZodIssue(parsedWake.error, file, "wake", 2)

  // Plugin-style static configParsers (3A): delegate registered module sections and ensure JSON-only output.
  const moduleSlices: Record<string, unknown> = {}
  if (parsers !== undefined) {
    for (const [sectionName, parser] of parsers) {
      const slice = parser(root[sectionName], file)
      assertJsonSerializable(slice, sectionName, file)
      moduleSlices[sectionName] = slice
    }
  }

  const tmux = moduleSlices["tmux"] !== undefined
    ? parseTmuxSection(moduleSlices["tmux"], defaults.tmux, file, 2)
    : parseTmuxSection(root["tmux"], defaults.tmux, file, 2)

  const harnesses = moduleSlices["harnesses"] !== undefined
    ? hydrateHarnessSlice(moduleSlices["harnesses"])
    : defaults.harnesses

  const remote = parseRemoteSection(root["remote"], file, 2)
  const settings: RuntimeSettings = {
    readMax: parseIntSetting(root["readMax"], file, "readMax", defaults.readMax, 1, 1000),
    staleMinutes: parseIntSetting(root["staleMinutes"], file, "staleMinutes", defaults.staleMinutes, 0, MAX_SECONDS),
    wait: {
      seconds: parsedWait.data.seconds ?? defaults.wait.seconds,
      maxSeconds: parsedWait.data.maxSeconds ?? defaults.wait.maxSeconds,
      maxIdle: parsedWait.data.maxIdle ?? defaults.wait.maxIdle,
    },
    capture: {
      lines: parsedCapture.data.lines ?? defaults.capture.lines,
      maxLines: parsedCapture.data.maxLines ?? defaults.capture.maxLines,
    },
    tmux,
    harnesses,
    wake: {
      enabled: parsedWake.data.enabled ?? defaults.wake.enabled,
      warnSeconds: parsedWake.data.warnSeconds ?? defaults.wake.warnSeconds,
    },
    ...(remote === undefined ? {} : { remote }),
  }

  return { settings, moduleSlices }
}

import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { link, open, readFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { parseTree, printParseErrorCode } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"
import {
  CHAT_ENV,
  CONFIG_FILES,
  CliError,
  assertName,
  canonicalJson,
  checkName,
  errorMessage,
  isErrno,
  outsideMarker,
  wakePath,
} from "@ttt/core"
import type {
  CallerEnv,
  ChatKind,
  HarnessSettings,
  QuietWindow,
  RemoteSettings,
  ResolvedHarness,
  RuntimeSettings,
  SerializedHarness,
  SerializedPattern,
  SerializedRuntimeSettings,
  Settings,
  SetupPaths,
  TmuxEnabledMode,
  TmuxTimingOptions,
} from "@ttt/core"
import { CONTROL_LIMIT } from "./protocol.ts"

export { outsideMarker, wakePath }
export type { CallerEnv, RuntimeSettings, SerializedRuntimeSettings, Settings, SetupPaths }

const DEFAULT_TMUX_TIMING: TmuxTimingOptions = {
  inputSettleMs: 800,
  postPasteMs: 500,
  enterPresses: 3,
  postSendMs: 300,
}

export interface LoadedDaemonConfig {
  home: string
  file: string | null
  configRevision: string
  settings: RuntimeSettings
  serialized: SerializedRuntimeSettings
  /** Retired keys present in the file: accepted and ignored; `config validate` names them once. */
  deprecated: string[]
}

/** Retired timing keys (turn-end delivery replaced them); old files keep them, so they parse and do nothing. */
export const DEPRECATED_KEYS = ["notifySeconds", "notifyOverrides", "notifyCooldownSeconds", "notifyCooldownOverrides"] as const

/**
 * Normal reply-needed mail wakes 10 s after the recipient's newest pending one, at most 60 s after its first.
 * ponytail: fixed, no setting; add one or a burst rule if measurements show split bursts. `TTT_TEST_QUIET_MS`
 * (tests only) shortens it to N ms quiet and 6N ms at most.
 */
export function quietWindow(env: NodeJS.ProcessEnv = process.env): QuietWindow {
  const test = Number(env["TTT_TEST_QUIET_MS"])
  return Number.isSafeInteger(test) && test > 0 ? { quietMs: test, maxMs: 6 * test } : { quietMs: 10_000, maxMs: 60_000 }
}

export function setupPaths(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): SetupPaths {
  const home = resolve(env["HOME"]?.trim() || homedir())
  const codexHome = env["CODEX_HOME"]?.trim()
  const xdgConfigHome = env["XDG_CONFIG_HOME"]?.trim()
  const opencodeConfig = env["OPENCODE_CONFIG"]?.trim()
  return {
    home,
    cwd: resolve(cwd),
    codexHome: resolve(codexHome || join(home, ".codex")),
    xdgConfigHome: resolve(xdgConfigHome || join(home, ".config")),
    ...(opencodeConfig ? { opencodeConfig: resolve(opencodeConfig) } : {}),
  }
}

export function daemonHome(env: NodeJS.ProcessEnv = process.env): string {
  return env["TTT_HOME"] ?? join(homedir(), ".ttt")
}

function emptyHarnesses(): HarnessSettings {
  return { declared: {}, source: "defaults" }
}

function parseHarnessesSection(raw: unknown, file: string): HarnessSettings {
  if (raw === undefined) return emptyHarnesses()
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CliError(`${file}: harnesses must be an object`, 2)
  }
  const declared: Record<string, ResolvedHarness> = {}
  let defaultName: string | undefined
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    checkName(() => { assertName(name, "harness name") }, file)
    const item = section(entry, file, `harnesses.${name}`, ["bin", "ready", "limited", "note", "default"])
    if (typeof item["bin"] !== "string" || item["bin"] === "") {
      throw new CliError(`${file}: harnesses.${name}.bin must be a non-empty string`, 2)
    }
    if (typeof item["ready"] !== "string" || item["ready"] === "") {
      throw new CliError(`${file}: harnesses.${name}.ready must be a regex string`, 2)
    }
    const ready = compileRegex(item["ready"], file, `harnesses.${name}.ready`)
    const limited = item["limited"] === undefined
      ? undefined
      : compileRegex(typeof item["limited"] === "string" ? item["limited"] : "", file, `harnesses.${name}.limited`)
    if (item["note"] !== undefined && typeof item["note"] !== "string") {
      throw new CliError(`${file}: harnesses.${name}.note must be a string`, 2)
    }
    if (item["default"] !== undefined && typeof item["default"] !== "boolean") {
      throw new CliError(`${file}: harnesses.${name}.default must be true or false`, 2)
    }
    if (item["default"] === true) {
      if (defaultName !== undefined) throw new CliError(`${file}: multiple harnesses marked default`, 2)
      defaultName = name
    }
    declared[name] = {
      name,
      bin: item["bin"],
      ready,
      ...(limited === undefined ? {} : { limited }),
      ...(typeof item["note"] === "string" ? { note: item["note"] } : {}),
    }
  }
  return { declared, ...(defaultName === undefined ? {} : { defaultName }), source: file }
}

function compileRegex(source: string, file: string, path: string): RegExp {
  if (source === "") throw new CliError(`${file}: ${path} must be a non-empty regex string`, 2)
  try {
    return new RegExp(source)
  } catch(error) {
    throw new CliError(`${file}: ${path}: ${errorMessage(error)}`, 2)
  }
}

export function defaultRuntimeSettings(): RuntimeSettings {
  return {
    readMax: 10,
    staleMinutes: 15,
    wait: { seconds: 120, maxSeconds: 300, maxIdle: 5 },
    capture: { lines: 40, maxLines: 500 },
    tmux: { ...DEFAULT_TMUX_TIMING, enabled: "auto", badges: true },
    harnesses: emptyHarnesses(),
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
    ...(settings.remote === undefined ? {} : { remote: { ...settings.remote, ...(settings.remote.tls === undefined ? {} : { tls: { ...settings.remote.tls } }) } }),
  }
}

/** Every top-level key the parser accepts; `$schema` lets an editor find config.schema.json. */
export const ROOT_KEYS = ["$schema", ...DEPRECATED_KEYS, "readMax", "staleMinutes", "wait", "capture", "tmux", "harnesses", "wake", "remote"]
export const SECTION_KEYS = {
  wait: ["seconds", "maxSeconds", "maxIdle"],
  capture: ["lines", "maxLines"],
  tmux: ["enabled", "inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"],
  wake: ["enabled", "warnSeconds"],
  remote: ["enabled", "host", "port", "token", "tls"],
}

function settingsSections(raw: unknown, file: string): {
  root: Record<string, unknown>
  wait: Record<string, unknown>
  capture: Record<string, unknown>
  tmux: Record<string, unknown>
  wake: Record<string, unknown>
  remote: Record<string, unknown> | undefined
} {
  const root = section(raw, file, "settings", ROOT_KEYS)
  if (root["$schema"] !== undefined && typeof root["$schema"] !== "string") throw new CliError(`${file}: $schema must be a string`, 2)
  const wait = section(root["wait"], file, "wait", SECTION_KEYS.wait)
  const capture = section(root["capture"], file, "capture", SECTION_KEYS.capture)
  const tmux = section(root["tmux"], file, "tmux", SECTION_KEYS.tmux)
  const wake = section(root["wake"], file, "wake", SECTION_KEYS.wake)
  const remote = root["remote"] === undefined ? undefined : section(root["remote"], file, "remote", SECTION_KEYS.remote)
  return { root, wait, capture, tmux, wake, remote }
}

function parseRemoteSection(raw: Record<string, unknown> | undefined, file: string, exitCode: number): RemoteSettings | undefined {
  if (raw === undefined) return undefined
  const enabled = raw["enabled"] === undefined ? false : raw["enabled"]
  if (typeof enabled !== "boolean") throw new CliError(`${file}: remote.enabled must be true or false`, exitCode)
  const host = raw["host"] === undefined ? "127.0.0.1" : raw["host"]
  if (typeof host !== "string" || host.trim() === "") throw new CliError(`${file}: remote.host must be a non-empty string`, exitCode)
  const port = raw["port"] === undefined ? 0 : raw["port"]
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new CliError(`${file}: remote.port must be an integer from 0 to 65535`, exitCode)
  }
  const token = raw["token"]
  if (token !== undefined && (typeof token !== "string" || token.trim() === "")) {
    throw new CliError(`${file}: remote.token must be a non-empty string`, exitCode)
  }
  if (enabled && token === undefined) {
    throw new CliError(`${file}: remote.token is required when remote.enabled is true`, exitCode)
  }
  let tls: { cert: string; key: string } | undefined
  if (raw["tls"] !== undefined) {
    const tlsObj = section(raw["tls"], file, "remote.tls", ["cert", "key"])
    if (typeof tlsObj["cert"] !== "string" || tlsObj["cert"] === "" || typeof tlsObj["key"] !== "string" || tlsObj["key"] === "") {
      throw new CliError(`${file}: remote.tls must specify non-empty cert and key paths`, exitCode)
    }
    tls = { cert: tlsObj["cert"], key: tlsObj["key"] }
  }
  return {
    enabled,
    host,
    port,
    ...(token === undefined ? {} : { token }),
    ...(tls === undefined ? {} : { tls }),
  }
}

function tmuxEnabledMode(value: unknown, file: string, fallback: TmuxEnabledMode, exitCode: number): TmuxEnabledMode {
  if (value === undefined) return fallback
  if (value === true || value === false || value === "auto") return value
  throw new CliError(`${file}: tmux.enabled must be true, false, or "auto"`, exitCode)
}

/** Strict validation for a daemon `op: "config"` snapshot received over the control socket. */
export function parseSerializedRuntimeSettings(raw: unknown): SerializedRuntimeSettings {
  const file = "daemon config response"
  const { root, wait, capture, tmux, wake, remote } = settingsSections(raw, file)
  const harnesses = section(root["harnesses"], file, "harnesses", ["declared", "defaultName", "source"])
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
  const reqPattern = (value: unknown, path: string): SerializedPattern => {
    const pat = section(value, file, path, ["source", "flags"])
    if (typeof pat["source"] !== "string" || typeof pat["flags"] !== "string") throw new CliError(`${file}: ${path} must be a pattern`, 4)
    new RegExp(pat["source"], pat["flags"])
    return { source: pat["source"], flags: pat["flags"] }
  }
  const declaredRaw = harnesses["declared"]
  if (typeof declaredRaw !== "object" || declaredRaw === null || Array.isArray(declaredRaw)) throw new CliError(`${file}: harnesses.declared must be an object`, 4)
  const declared: Record<string, SerializedHarness> = {}
  for (const [name, entry] of Object.entries(declaredRaw)) {
    checkName(() => { assertName(name, "harness name") }, file)
    const item = section(entry, file, `harnesses.declared.${name}`, ["name", "bin", "ready", "limited", "note"])
    if (item["name"] !== name || typeof item["bin"] !== "string" || item["bin"] === "") throw new CliError(`${file}: invalid harness ${name}`, 4)
    if (item["note"] !== undefined && typeof item["note"] !== "string") throw new CliError(`${file}: invalid harness note for ${name}`, 4)
    declared[name] = {
      name,
      bin: item["bin"],
      ready: reqPattern(item["ready"], `harnesses.declared.${name}.ready`),
      ...(item["limited"] === undefined ? {} : { limited: reqPattern(item["limited"], `harnesses.declared.${name}.limited`) }),
      ...(item["note"] === undefined ? {} : { note: item["note"] }),
    }
  }
  const defaultName = harnesses["defaultName"]
  if (defaultName !== null && (typeof defaultName !== "string" || !Object.hasOwn(declared, defaultName))) {
    throw new CliError(`${file}: invalid harnesses.defaultName`, 4)
  }
  if (typeof harnesses["source"] !== "string") throw new CliError(`${file}: invalid harnesses.source`, 4)
  return {
    readMax: reqInt(root["readMax"], "readMax", 1, 1000),
    staleMinutes: reqInt(root["staleMinutes"], "staleMinutes", 0, MAX_SECONDS),
    wait: {
      seconds: reqInt(wait["seconds"], "wait.seconds", 1, MAX_SECONDS),
      maxSeconds: reqInt(wait["maxSeconds"], "wait.maxSeconds", 1, MAX_SECONDS),
      maxIdle: reqInt(wait["maxIdle"], "wait.maxIdle", 1),
    },
    capture: {
      lines: reqInt(capture["lines"], "capture.lines", 1),
      maxLines: reqInt(capture["maxLines"], "capture.maxLines", 1),
    },
    tmux: {
      enabled: tmuxEnabledMode(tmux["enabled"], file, "auto", 4),
      inputSettleMs: reqInt(tmux["inputSettleMs"], "tmux.inputSettleMs", 0, MAX_TIMER_MS),
      postPasteMs: reqInt(tmux["postPasteMs"], "tmux.postPasteMs", 0, MAX_TIMER_MS),
      enterPresses: reqInt(tmux["enterPresses"], "tmux.enterPresses", 0),
      postSendMs: reqInt(tmux["postSendMs"], "tmux.postSendMs", 0, MAX_TIMER_MS),
      badges: reqBool(tmux["badges"], "tmux.badges"),
    },
    harnesses: { declared, defaultName, source: harnesses["source"] },
    wake: { enabled: reqBool(wake["enabled"], "wake.enabled"), warnSeconds: warnSeconds(wake["warnSeconds"], file, 300) },
    ...(remote === undefined ? {} : { remote: parseRemoteSection(remote, file, 4)! }),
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
    harnesses: { declared, ...(raw.harnesses.defaultName === null ? {} : { defaultName: raw.harnesses.defaultName }), source: raw.harnesses.source },
    wake: { ...raw.wake },
    ...(raw.remote === undefined ? {} : { remote: { ...raw.remote, ...(raw.remote.tls === undefined ? {} : { tls: { ...raw.remote.tls } }) } }),
  }
}

function configRevisionOf(serialized: SerializedRuntimeSettings): string {
  const declared = Object.fromEntries(Object.entries(serialized.harnesses.declared).map(([name, preset]) => [name,
    { bin: preset.bin, ready: preset.ready, limited: preset.limited ?? null }]))
  const effective = { readMax: serialized.readMax, staleMinutes: serialized.staleMinutes, wait: serialized.wait, capture: serialized.capture,
    tmux: serialized.tmux, wake: serialized.wake, harnesses: { declared, defaultName: serialized.harnesses.defaultName } }
  return createHash("sha256").update(canonicalJson(effective)).digest("hex")
}

/**
 * The only place ttt reads `process.env` for a caller: `TTT_HOME`, `TMUX_PANE`, `PATH`, `CHAT_ENV`,
 * route homes and agy server credentials. Never touches disk.
 */
export function callerEnv(env: NodeJS.ProcessEnv = process.env): CallerEnv {
  const home = daemonHome(env)
  const all = Object.entries(CHAT_ENV).flatMap(([harness, name]) => {
    const chat = env[name]?.trim()
    return chat === undefined || chat === "" ? [] : [{ harness: harness as ChatKind, chat }]
  })
  // agy keeps the chat variables of the harness that started it, so its own chat is the innermost one.
  const chats = all.some((item) => item.harness === "antigravity") ? all.filter((item) => item.harness === "antigravity") : all
  const user = env["HOME"]?.trim() || homedir()
  const routeHomes = { opencodeState: join(env["XDG_STATE_HOME"]?.trim() || join(user, ".local", "state"), "opencode"),
    codexHome: resolve(env["CODEX_HOME"]?.trim() || join(user, ".codex")), antigravityHome: join(user, ".gemini", "antigravity-cli") }
  const address = env["ANTIGRAVITY_LS_ADDRESS"]?.trim()
  const token = env["ANTIGRAVITY_CSRF_TOKEN"]?.trim()
  const antigravityServer = address && token ? { address, token } : null
  const remoteUrl = env["TTT_REMOTE_URL"]?.trim()
  const remoteToken = env["TTT_REMOTE_TOKEN"]?.trim()
  return {
    home,
    currentPane: env["TMUX_PANE"]?.trim() || undefined,
    path: env["PATH"],
    chats,
    routeHomes,
    antigravityServer,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(remoteToken ? { remoteToken } : {}),
  }
}

/** Daemon-owned runtime config loader (DEC-170): reads `config.jsonc` then `config.json` once at startup. */
export async function loadDaemonConfig(home: string): Promise<LoadedDaemonConfig> {
  const defaults = defaultRuntimeSettings()
  const found = await readConfigFile(home)
  const settings = found ? applySettings(defaults, found.file, found.text) : defaults
  const deprecated = found ? DEPRECATED_KEYS.filter((key) => readPath(jsonc(found.file, found.text), [key]) !== undefined) : []
  const serialized = serializeRuntimeSettings(settings)
  const configRevision = configRevisionOf(serialized)
  const file = found?.file ?? null
  // Enforce the daemon control response frame cap at preflight so no ready daemon can fail `op: "config"`.
  const frame = JSON.stringify({ v: 1, callId: "0".repeat(36), kind: "config", home, instanceId: "0".repeat(36), configRevision, file, settings: serialized })
  if (Buffer.byteLength(frame) + 1 > CONTROL_LIMIT) {
    throw new CliError(`${file ?? home}: effective configuration exceeds the ${CONTROL_LIMIT}-byte daemon control limit`, 2)
  }
  return { home, file, configRevision, settings, serialized, deprecated }
}

/** The first existing config file; a malformed one fails in `applySettings` rather than falling through. */
async function readConfigFile(home: string): Promise<{ file: string; text: string } | undefined> {
  for (const name of CONFIG_FILES) {
    const file = join(home, name)
    try {
      return { file, text: await readFile(file, "utf8") }
    } catch(error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
  }
  return undefined
}

/** Materialize a jsonc-parser AST into null-prototype objects so legal keys like `__proto__` and `constructor` stay own properties. */
function jsoncValue(node: Node | undefined): unknown {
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

function jsonc(file: string, text: string): unknown {
  const errors: ParseError[] = []
  const raw: unknown = jsoncValue(parseTree(text, errors, { allowTrailingComma: true }))
  if (errors[0]) throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  return raw
}

function applySettings(defaults: RuntimeSettings, file: string, text: string): RuntimeSettings {
  const { root, wait, capture, tmux, wake, remote } = settingsSections(jsonc(file, text), file)
  const int = (value: unknown, path: string, fallback: number, max?: number): number => positiveInt(value, file, path, fallback, max)
  const atLeastOne = (value: unknown, path: string, fallback: number, max?: number): number => {
    const parsed = int(value, path, fallback, max)
    if (parsed < 1) throw new CliError(`${file}: ${path} must be an integer of at least 1`, 2)
    return parsed
  }

  const pacing = {
    enabled: tmuxEnabledMode(tmux["enabled"], file, defaults.tmux.enabled, 2),
    inputSettleMs: int(tmux["inputSettleMs"], "tmux.inputSettleMs", defaults.tmux.inputSettleMs, MAX_TIMER_MS),
    postPasteMs: int(tmux["postPasteMs"], "tmux.postPasteMs", defaults.tmux.postPasteMs, MAX_TIMER_MS),
    enterPresses: int(tmux["enterPresses"], "tmux.enterPresses", defaults.tmux.enterPresses),
    postSendMs: int(tmux["postSendMs"], "tmux.postSendMs", defaults.tmux.postSendMs, MAX_TIMER_MS),
    badges: bool(tmux["badges"], file, "tmux.badges", defaults.tmux.badges),
  }
  // One delivery sleeps settle + postPaste per press + postSend; callers add a 2 s deadline margin.
  const deliveryMs = pacing.inputSettleMs + pacing.postPasteMs * Math.max(1, pacing.enterPresses) + pacing.postSendMs + 2000
  if (!Number.isSafeInteger(deliveryMs)) {
    throw new CliError(`${file}: tmux pacing inputSettleMs + postPasteMs * enterPresses + postSendMs must be at most ${Number.MAX_SAFE_INTEGER - 2000} ms`, 2)
  }

  const parsedRemote = parseRemoteSection(remote, file, 2)
  return {
    readMax: atLeastOne(root["readMax"], "readMax", defaults.readMax, 1000),
    staleMinutes: positiveInt(root["staleMinutes"], file, "staleMinutes", defaults.staleMinutes, MAX_SECONDS),
    wait: {
      seconds: atLeastOne(wait["seconds"], "wait.seconds", defaults.wait.seconds, MAX_SECONDS),
      maxSeconds: atLeastOne(wait["maxSeconds"], "wait.maxSeconds", defaults.wait.maxSeconds, MAX_SECONDS),
      maxIdle: atLeastOne(wait["maxIdle"], "wait.maxIdle", defaults.wait.maxIdle),
    },
    capture: {
      lines: atLeastOne(capture["lines"], "capture.lines", defaults.capture.lines),
      maxLines: atLeastOne(capture["maxLines"], "capture.maxLines", defaults.capture.maxLines),
    },
    tmux: pacing,
    harnesses: parseHarnessesSection(root["harnesses"], file),
    wake: { enabled: bool(wake["enabled"], file, "wake.enabled", defaults.wake.enabled), warnSeconds: warnSeconds(wake["warnSeconds"], file, defaults.wake.warnSeconds) },
    ...(parsedRemote === undefined ? {} : { remote: parsedRemote }),
  }
}

// ponytail: a 4-helper validator instead of a schema library; the settings shape is flat and tiny.
function section(value: unknown, file: string, path: string, known: string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError(`${file}: ${path} must be an object`, 2)
  }
  const unknown = Object.keys(value).find((key) => !known.includes(key))
  if (unknown) throw new CliError(`${file}: unknown setting "${path === "settings" ? "" : `${path}.`}${unknown}"`, 2)
  return value as Record<string, unknown>
}

/** Node timers clamp delays above 2^31-1 ms; second-valued settings stay below that once multiplied. */
const MAX_TIMER_MS = 2 ** 31 - 1
const MAX_SECONDS = Math.floor(MAX_TIMER_MS / 1000)

function positiveInt(value: unknown, file: string, path: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new CliError(`${file}: ${path} must be an integer from 0 to ${max}`, 2)
  }
  return value
}

function warnSeconds(value: unknown, file: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 10 || value > 86_400) {
    throw new CliError(`${file}: wake.warnSeconds must be an integer from 10 to 86400`, 2)
  }
  return value
}

/** The daemon's environment with the chat's `CODEX_HOME`, for `codex queue` (REQ-37). */
export function codexEnv(codexHome: string): NodeJS.ProcessEnv {
  return { ...process.env, CODEX_HOME: codexHome }
}

function bool(value: unknown, file: string, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== "boolean") throw new CliError(`${file}: ${path} must be true or false`, 2)
  return value
}

/** Old settings filenames, highest priority first. Migration input only, never read at runtime. */
const LEGACY_SETTINGS_FILES = ["settings.jsonc", "settings.json"] as const
/** Values the new schema still supports, in reporting order. Retired `boardRoot`/lock keys stay out. */
const LEGACY_KEYS = ["readMax", "wait.seconds", "wait.maxSeconds", "wait.maxIdle",
  "capture.lines", "capture.maxLines", "tmux.inputSettleMs", "tmux.postPasteMs", "tmux.enterPresses",
  "tmux.postSendMs", "tmux.badges", "harnesses"] as const

export type LegacyConfigCopy = {
  /** Published `config.jsonc` path, or null when nothing was written. */
  published: string | null
  copied: string[]
  skipped: { key: string; reason: string }[]
  /** Set when the config is published but its staging file could not be removed. */
  stagingCleanupFailure: string | null
}

/**
 * Copies supported old setting values into an absent `config.jsonc`. Values, not old comments: the old file
 * and any backup keep the original bytes. Publication uses an exclusive link, so an existing
 * `config.jsonc`/`config.json` is never replaced and no JSONC file shadows a JSON one.
 */
export async function copyLegacySettings(home: string): Promise<LegacyConfigCopy> {
  for (const name of CONFIG_FILES) {
    if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) {
      return { published: null, copied: [], skipped: [{ key: "*", reason: `${name} already exists; config left untouched` }], stagingCleanupFailure: null }
    }
  }
  const legacy = await readLegacySettings(home)
  if (legacy === null) return { published: null, copied: [], skipped: [], stagingCleanupFailure: null }
  const { file, text } = legacy
  let raw: unknown
  try {
    const errors: ParseError[] = []
    raw = jsoncValue(parseTree(text, errors, { allowTrailingComma: true }))
    if (errors[0]) throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  } catch(error) {
    return { published: null, copied: [], skipped: [{ key: "*", reason: `unreadable old settings: ${errorMessage(error)}` }], stagingCleanupFailure: null }
  }
  const present = LEGACY_KEYS.filter((key) => readPath(raw, key.split(".")) !== undefined)
  const values: Record<string, unknown> = {}
  for (const key of present) values[key] = readPath(raw, key.split("."))
  const skipped: { key: string; reason: string }[] = []
  for (const key of unsupportedKeys(raw)) skipped.push({ key, reason: `${file}: unsupported old setting; not copied` })
  const validate = (keys: string[], defaults = defaultRuntimeSettings()): void => {
    applySettings(defaults, `${file} (legacy copy)`, json(nested(keys, (key) => values[key])))
  }
  // Scalar validation uses neutral tmux pacing, so bounds are judged per value and not by an aggregate.
  const neutral = defaultRuntimeSettings()
  neutral.tmux = { ...neutral.tmux, inputSettleMs: 0, postPasteMs: 0, enterPresses: 1, postSendMs: 0 }
  const scalars = present.filter((key) => {
    try { validate([key], neutral); return true } catch(error) {
      skipped.push({ key, reason: `${errorMessage(error)}; not copied` })
      return false
    }
  })
  let copied: string[] = scalars
  try {
    validate(copied)
  } catch(error) {
    // Only the coupled tmux pacing group can conflict while every scalar is valid; report it and keep the rest.
    const pacing = copied.filter((key) => key.startsWith("tmux.") && !["tmux.badges", "tmux.enabled"].includes(key))
    const remaining = copied.filter((key) => !pacing.includes(key))
    if (pacing.length === 0 || !safeValidate(validate, remaining)) {
      return { published: null, copied: [], skipped: [...skipped, { key: "*", reason: `${errorMessage(error)}; config not published` }], stagingCleanupFailure: null }
    }
    skipped.push({ key: "tmux", reason: `${errorMessage(error)}; coupled pacing group not copied` })
    copied = remaining
  }
  if (copied.length === 0) return { published: null, copied: [], skipped, stagingCleanupFailure: null }
  const result = await publishConfig(home, nested(copied, (key) => values[key]))
  return result.published === null
    ? { published: null, copied: [], skipped: [...skipped, { key: "*", reason: "config.json or config.jsonc appeared during publication; config left untouched" }], stagingCleanupFailure: result.stagingCleanupFailure }
    : { published: result.published, copied, skipped, stagingCleanupFailure: result.stagingCleanupFailure }
}

async function readLegacySettings(home: string): Promise<{ file: string; text: string } | null> {
  for (const name of LEGACY_SETTINGS_FILES) {
    const file = join(home, name)
    try { return { file, text: await readFile(file, "utf8") } } catch(error) { if (!isErrno(error, "ENOENT")) throw error }
  }
  return null
}

function readPath(raw: unknown, path: string[]): unknown {
  let value = raw
  for (const step of path) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    value = (value as Record<string, unknown>)[step]
  }
  return value
}

/** Rebuilds only the given dotted paths, so a copied file holds supported values and nothing else. */
function nested(keys: string[], value: (key: string) => unknown): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  for (const key of keys) {
    const path = key.split(".")
    let node = root
    for (const step of path.slice(0, -1)) {
      if (typeof node[step] !== "object" || node[step] === null) node[step] = {}
      node = node[step] as Record<string, unknown>
    }
    node[path[path.length - 1] as string] = value(key)
  }
  return root
}

const NESTED_SECTIONS = { wait: SECTION_KEYS.wait, capture: SECTION_KEYS.capture,
  tmux: ["inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"] } as const

function safeValidate(validate: (keys: string[]) => void, keys: string[]): boolean {
  try { validate(keys); return true } catch { return false }
}

function unsupportedKeys(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return []
  const skipped: string[] = []
  for (const [key, value] of Object.entries(raw)) {
    if (!LEGACY_KEYS.some((path) => path === key || path.startsWith(`${key}.`))) { skipped.push(key); continue }
    if (!(key in NESTED_SECTIONS)) continue
    if (typeof value !== "object" || value === null) continue
    const known: readonly string[] = NESTED_SECTIONS[key as keyof typeof NESTED_SECTIONS]
    const inner = value as Record<string, unknown>
    for (const name of Object.keys(inner)) if (!known.includes(name)) skipped.push(`${key}.${name}`)
  }
  return skipped
}

/** Atomic no-overwrite publication: write and flush a stage file, then link it under the final name. */
async function publishConfig(home: string, values: Record<string, unknown>): Promise<{ published: string | null; stagingCleanupFailure: string | null }> {
  const target = join(home, "config.jsonc")
  const stage = join(home, `.config.jsonc.${process.pid}.${randomUUID()}.stage`)
  const handle = await open(stage, "wx", 0o600)
  try { await handle.writeFile(`${json(values)}\n`); await handle.sync() } finally { await handle.close() }
  // Rechecked immediately before the exclusive link; this narrows, but does not close, an external-editor race.
  for (const name of CONFIG_FILES) {
    if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) {
      await unlink(stage)
      return { published: null, stagingCleanupFailure: null }
    }
  }
  let linked = false
  try {
    try { await link(stage, target) } catch(error) {
      if (isErrno(error, "EEXIST")) return { published: null, stagingCleanupFailure: null }
      throw error
    }
    linked = true
    await flushDirectory(home)
  } catch(error) {
    if (linked) throw new Error(`config published at ${target} but its directory flush failed: ${errorMessage(error)}`, { cause: error })
    throw error
  }
  let stagingCleanupFailure: string | null = null
  try { await unlink(stage) } catch(error) { stagingCleanupFailure = errorMessage(error) }
  return { published: target, stagingCleanupFailure }
}

async function flushDirectory(path: string): Promise<void> {
  const handle = await open(path, "r")
  try { await handle.sync() } finally { await handle.close() }
}

function json(value: unknown): string { return JSON.stringify(value, null, 2) }

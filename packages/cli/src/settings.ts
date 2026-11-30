import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { link, open, readFile, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { parse, printParseErrorCode } from "jsonc-parser"
import type { ParseError } from "jsonc-parser"
import { DEFAULT_TMUX_OPTIONS } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { assertName, canonicalJson, isErrno } from "@ttt/board"
import type { ChatKind } from "@ttt/board"

import { checkName, CliError, errorMessage } from "./cli-error.ts"
import { parseHarnesses, shippedHarnesses } from "./harnesses.ts"
import type { HarnessSettings } from "./harnesses.ts"

export interface Settings {
  /** `$TTT_HOME`, default `~/.ttt`. Holds the config file and the boards. */
  home: string
  notifySeconds: number
  /** Per-window batching windows; a missing name falls back to `notifySeconds`. */
  notifyOverrides: Record<string, number>
  readMax: number
  /** `ttt threads --state stale` threshold in minutes; 0 disables the stale filter and mark. */
  staleMinutes: number
  /**
   * `--wait` defaults: how long a wait lasts without `--timeout`, the most any wait may last,
   * and after how many consecutive empty `read --wait`s the next wait exits at once.
   */
  wait: { seconds: number; maxSeconds: number; maxIdle: number }
  capture: { lines: number; maxLines: number }
  tmux: TmuxOptions & {
    /** `false` refuses tmux operations before any effect. */
    enabled: boolean
    /** Mirror unread counts into `@ttt_unread` window options after each command. */
    badges: boolean
  }
  /** Harnesses `ttt create --harness` may start, and which one a bare `--harness` means. */
  harnesses: HarnessSettings
  /** `$TMUX_PANE`: the pane this process was started in, needed to identify the caller's window. */
  currentPane: string | undefined
  /** `$PATH`, for doctor's harness binary lookup. */
  path: string | undefined
  /** Harness chat session IDs this process runs under; `ttt join` binds one, later commands resolve it. */
  chats: { harness: ChatKind; chat: string }[]
  /** Native wake (REQ-40) and the sender warning delay in seconds (REQ-39). */
  wake: { enabled: boolean; warnSeconds: number }
  /** Where `ttt join` finds a chat's wake route (REQ-37): OpenCode's state folder, `CODEX_HOME` and the agy home. */
  routeHomes: { opencodeState: string; codexHome: string; antigravityHome: string }
  /** The agy language server this agent shell talks to; only an agy tool shell has it, never a hook. */
  antigravityServer: { address: string; token: string } | null
}

/** The tool environment each native harness gives the commands its agent runs. */
const CHAT_ENV: Record<ChatKind, string> = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", opencode: "OPENCODE_SESSION_ID", antigravity: "ANTIGRAVITY_CONVERSATION_ID", shell: "TTT_CHAT" }

/** Installer targets for `ttt setup`. Read here so setup receives paths, not the environment. */
export interface SetupPaths {
  home: string
  cwd: string
  codexHome: string
  xdgConfigHome: string
  opencodeConfig?: string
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

/** Highest priority first. Old `settings.json(c)` is migration input only, never read here. */
const CONFIG_FILES = ["config.jsonc", "config.json"] as const

/** Control/status can select a home without parsing configuration or discovering a teammate. */
/** A file in the home's `wake` folder (the folder itself with no name): triggers, route, idle and title markers. */
export function wakePath(home: string, file = ""): string {
  return join(home, "wake", file)
}

export function daemonHome(env: NodeJS.ProcessEnv = process.env): string {
  return env["TTT_HOME"] ?? join(homedir(), ".ttt")
}

export async function daemonSettings(env: NodeJS.ProcessEnv = process.env): Promise<{ home: string; configRevision: string }> {
  const settings = await resolveSettings(env)
  const declared = Object.fromEntries(Object.entries(settings.harnesses.declared).map(([name, preset]) => [name,
    { bin: preset.bin, ready: { source: preset.ready.source, flags: preset.ready.flags },
      limited: preset.limited ? { source: preset.limited.source, flags: preset.limited.flags } : null }]))
  const effective = { notifySeconds: settings.notifySeconds, notifyOverrides: settings.notifyOverrides,
    readMax: settings.readMax, wait: settings.wait, capture: settings.capture, tmux: settings.tmux, wake: settings.wake,
    harnesses: { declared, defaultName: settings.harnesses.defaultName ?? null } }
  return { home: settings.home, configRevision: createHash("sha256").update(canonicalJson(effective)).digest("hex") }
}

function defaultSettings(home: string): Settings {
  return {
    home,
    notifySeconds: 20,
    notifyOverrides: {},
    readMax: 10,
    staleMinutes: 15,
    wait: { seconds: 120, maxSeconds: 300, maxIdle: 5 },
    capture: { lines: 40, maxLines: 500 },
    tmux: { ...DEFAULT_TMUX_OPTIONS, enabled: true, badges: true },
    harnesses: shippedHarnesses(),
    currentPane: undefined,
    path: undefined,
    chats: [],
    wake: { enabled: true, warnSeconds: 300 },
    routeHomes: { opencodeState: join(homedir(), ".local", "state", "opencode"), codexHome: join(homedir(), ".codex"),
      antigravityHome: join(homedir(), ".gemini", "antigravity-cli") },
    antigravityServer: null,
  }
}

/**
 * The only place ttt reads `process.env`: `TTT_HOME` picks the home, `TMUX_PANE` names the caller's pane,
 * and `CHAT_ENV` names its harness chats.
 */
export async function resolveSettings(env: NodeJS.ProcessEnv = process.env): Promise<Settings> {
  const home = env["TTT_HOME"] ?? join(homedir(), ".ttt")
  const defaults = defaultSettings(home)
  const found = await readConfigFile(home)
  const settings = found ? applySettings(defaults, found.file, found.text) : defaults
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
  return { ...settings, currentPane: env["TMUX_PANE"]?.trim() || undefined, path: env["PATH"], chats, routeHomes, antigravityServer }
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

function applySettings(defaults: Settings, file: string, text: string): Settings {
  const errors: ParseError[] = []
  const raw: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors[0]) {
    throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  }
  const root = section(raw, file, "settings", ["notifySeconds", "notifyOverrides", "readMax", "staleMinutes", "wait", "capture", "tmux", "harnesses", "wake"])
  const wait = section(root["wait"], file, "wait", ["seconds", "maxSeconds", "maxIdle"])
  const capture = section(root["capture"], file, "capture", ["lines", "maxLines"])
  const tmux = section(root["tmux"], file, "tmux", ["enabled", "inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"])
  const wake = section(root["wake"], file, "wake", ["enabled", "warnSeconds"])
  const int = (value: unknown, path: string, fallback: number, max?: number): number => positiveInt(value, file, path, fallback, max)
  const atLeastOne = (value: unknown, path: string, fallback: number, max?: number): number => {
    const parsed = int(value, path, fallback, max)
    if (parsed < 1) throw new CliError(`${file}: ${path} must be an integer of at least 1`, 2)
    return parsed
  }

  const pacing = {
    enabled: bool(tmux["enabled"], file, "tmux.enabled", defaults.tmux.enabled),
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

  return {
    home: defaults.home,
    notifySeconds: int(root["notifySeconds"], "notifySeconds", defaults.notifySeconds, MAX_SECONDS),
    notifyOverrides: notifyOverrides(root["notifyOverrides"], file),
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
    harnesses: parseHarnesses(root["harnesses"], file),
    wake: { enabled: bool(wake["enabled"], file, "wake.enabled", defaults.wake.enabled), warnSeconds: warnSeconds(wake["warnSeconds"], file, defaults.wake.warnSeconds) },
    currentPane: defaults.currentPane,
    path: defaults.path,
    chats: defaults.chats,
    routeHomes: defaults.routeHomes,
    antigravityServer: defaults.antigravityServer,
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

/** Per-window batching windows. Keys are window names, values are non-negative seconds. */
function notifyOverrides(value: unknown, file: string): Record<string, number> {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError(`${file}: notifyOverrides must be an object`, 2)
  }
  const overrides: Record<string, number> = {}
  for (const [name, seconds] of Object.entries(value)) {
    checkName(() => { assertName(name, "notifyOverrides window name") }, file)
    overrides[name] = positiveInt(seconds, file, `notifyOverrides.${name}`, 0, MAX_SECONDS)
  }
  return overrides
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
const LEGACY_KEYS = ["notifySeconds", "notifyOverrides", "readMax", "wait.seconds", "wait.maxSeconds", "wait.maxIdle",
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
    raw = parse(text, errors, { allowTrailingComma: true })
    if (errors[0]) throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  } catch(error) {
    return { published: null, copied: [], skipped: [{ key: "*", reason: `unreadable old settings: ${errorMessage(error)}` }], stagingCleanupFailure: null }
  }
  const present = LEGACY_KEYS.filter((key) => readPath(raw, key.split(".")) !== undefined)
  const values: Record<string, unknown> = {}
  for (const key of present) values[key] = readPath(raw, key.split("."))
  const skipped: { key: string; reason: string }[] = []
  for (const key of unsupportedKeys(raw)) skipped.push({ key, reason: `${file}: unsupported old setting; not copied` })
  const validate = (keys: string[], defaults = defaultSettings(home)): void => {
    applySettings(defaults, `${file} (legacy copy)`, json(nested(keys, (key) => values[key])))
  }
  // Scalar validation uses neutral tmux pacing, so bounds are judged per value and not by an aggregate.
  const neutral = defaultSettings(home)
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

const NESTED_SECTIONS = { wait: ["seconds", "maxSeconds", "maxIdle"], capture: ["lines", "maxLines"],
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

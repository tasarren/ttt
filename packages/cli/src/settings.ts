import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import { parse, printParseErrorCode } from "jsonc-parser"
import type { ParseError } from "jsonc-parser"
import { DEFAULT_TMUX_OPTIONS } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { assertName, canonicalJson, isErrno } from "@ttt/board"
import type { LockOptions } from "@ttt/board"

import { CliError } from "./cli-error.ts"
import { parseHarnesses, shippedHarnesses } from "./harnesses.ts"
import type { HarnessSettings } from "./harnesses.ts"

export interface Settings {
  /** `$TTT_HOME`, default `~/.ttt`. Holds the settings file and, by default, the boards. */
  home: string
  /** Boards live at `<boardRoot>/<tmux session name>`. */
  boardRoot: string
  notifySeconds: number
  /** Per-window batching windows; a missing name falls back to `notifySeconds`. */
  notifyOverrides: Record<string, number>
  readMax: number
  /**
   * `--wait` defaults: how long a wait lasts without `--timeout`, the most any wait may last,
   * and after how many consecutive empty `read --wait`s the next wait exits at once.
   */
  wait: { seconds: number; maxSeconds: number; maxIdle: number }
  capture: { lines: number; maxLines: number }
  lock: LockOptions
  tmux: TmuxOptions & {
    /** Mirror unread counts into `@ttt_unread` window options after each command. */
    badges: boolean
  }
  /** Harnesses `ttt create --harness` may start, and which one a bare `--harness` means. */
  harnesses: HarnessSettings
  /** `$TMUX_PANE`: the pane this process was started in, needed to identify the caller's window. */
  currentPane: string | undefined
  /** `$PATH`, for doctor's harness binary lookup. */
  path: string | undefined
}

export const SETTINGS_FILES = ["settings.jsonc", "settings.json"] as const

/** Control/status can select a home without parsing configuration or discovering a teammate. */
export function daemonHome(env: NodeJS.ProcessEnv = process.env): string {
  return env["TTT_HOME"] ?? join(homedir(), ".ttt")
}

export async function daemonSettings(): Promise<{ home: string; configRevision: string }> {
  const settings = await resolveSettings()
  const declared = Object.fromEntries(Object.entries(settings.harnesses.declared).map(([name, preset]) => [name,
    { bin: preset.bin, ready: { source: preset.ready.source, flags: preset.ready.flags },
      limited: preset.limited ? { source: preset.limited.source, flags: preset.limited.flags } : null }]))
  const effective = { notifySeconds: settings.notifySeconds, notifyOverrides: settings.notifyOverrides,
    readMax: settings.readMax, wait: settings.wait, capture: settings.capture, tmux: settings.tmux,
    harnesses: { declared, defaultName: settings.harnesses.defaultName ?? null } }
  return { home: settings.home, configRevision: createHash("sha256").update(canonicalJson(effective)).digest("hex") }
}

export function defaultSettings(home: string): Settings {
  return {
    home,
    boardRoot: join(home, "boards"),
    notifySeconds: 20,
    notifyOverrides: {},
    readMax: 10,
    wait: { seconds: 120, maxSeconds: 300, maxIdle: 5 },
    capture: { lines: 40, maxLines: 500 },
    lock: { timeoutMs: 10_000, staleMs: 60_000 },
    tmux: { ...DEFAULT_TMUX_OPTIONS, badges: true },
    harnesses: shippedHarnesses(),
    currentPane: undefined,
    path: undefined,
  }
}

/** The only place ttt reads `process.env`: `TTT_HOME` picks the home, `TMUX_PANE` names the caller's pane. */
export async function resolveSettings(env: NodeJS.ProcessEnv = process.env): Promise<Settings> {
  const home = env["TTT_HOME"] ?? join(homedir(), ".ttt")
  const defaults = defaultSettings(home)
  const found = await readSettingsFile(home)
  const settings = found ? applySettings(defaults, found.file, found.text) : defaults
  return { ...settings, currentPane: env["TMUX_PANE"], path: env["PATH"] }
}

export async function readSettingsFile(home: string): Promise<{ file: string; text: string } | undefined> {
  for (const name of SETTINGS_FILES) {
    const file = join(home, name)
    try {
      return { file, text: await readFile(file, "utf8") }
    } catch(error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
  }
  return undefined
}

export function applySettings(defaults: Settings, file: string, text: string): Settings {
  const errors: ParseError[] = []
  const raw: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors[0]) {
    throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)
  }
  const root = section(raw, file, "settings", ["boardRoot", "notifySeconds", "notifyOverrides", "readMax", "wait", "capture", "lock", "tmux", "harnesses"])
  const wait = section(root["wait"], file, "wait", ["seconds", "maxSeconds", "maxIdle"])
  const capture = section(root["capture"], file, "capture", ["lines", "maxLines"])
  const lock = section(root["lock"], file, "lock", ["timeoutMs", "staleMs"])
  const tmux = section(root["tmux"], file, "tmux", ["inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"])
  const int = (value: unknown, path: string, fallback: number): number => positiveInt(value, file, path, fallback)
  const atLeastOne = (value: unknown, path: string, fallback: number): number => {
    const parsed = int(value, path, fallback)
    if (parsed < 1) throw new CliError(`${file}: ${path} must be an integer of at least 1`, 2)
    return parsed
  }

  return {
    home: defaults.home,
    boardRoot: expandHome(text_(root["boardRoot"], file, "boardRoot", defaults.boardRoot)),
    notifySeconds: int(root["notifySeconds"], "notifySeconds", defaults.notifySeconds),
    notifyOverrides: notifyOverrides(root["notifyOverrides"], file),
    readMax: atLeastOne(root["readMax"], "readMax", defaults.readMax),
    wait: {
      seconds: atLeastOne(wait["seconds"], "wait.seconds", defaults.wait.seconds),
      maxSeconds: atLeastOne(wait["maxSeconds"], "wait.maxSeconds", defaults.wait.maxSeconds),
      maxIdle: atLeastOne(wait["maxIdle"], "wait.maxIdle", defaults.wait.maxIdle),
    },
    capture: {
      lines: atLeastOne(capture["lines"], "capture.lines", defaults.capture.lines),
      maxLines: atLeastOne(capture["maxLines"], "capture.maxLines", defaults.capture.maxLines),
    },
    lock: {
      timeoutMs: int(lock["timeoutMs"], "lock.timeoutMs", defaults.lock.timeoutMs),
      staleMs: int(lock["staleMs"], "lock.staleMs", defaults.lock.staleMs),
    },
    tmux: {
      inputSettleMs: int(tmux["inputSettleMs"], "tmux.inputSettleMs", defaults.tmux.inputSettleMs),
      postPasteMs: int(tmux["postPasteMs"], "tmux.postPasteMs", defaults.tmux.postPasteMs),
      enterPresses: int(tmux["enterPresses"], "tmux.enterPresses", defaults.tmux.enterPresses),
      postSendMs: int(tmux["postSendMs"], "tmux.postSendMs", defaults.tmux.postSendMs),
      badges: bool(tmux["badges"], file, "tmux.badges", defaults.tmux.badges),
    },
    harnesses: parseHarnesses(root["harnesses"], file),
    currentPane: defaults.currentPane,
    path: defaults.path,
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

function positiveInt(value: unknown, file: string, path: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CliError(`${file}: ${path} must be a non-negative integer`, 2)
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
    try {
      assertName(name, "notifyOverrides window name")
    } catch(error) {
      throw new CliError(`${file}: ${error instanceof Error ? error.message : String(error)}`, 2)
    }
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0) {
      throw new CliError(`${file}: notifyOverrides.${name} must be a non-negative integer`, 2)
    }
    overrides[name] = seconds
  }
  return overrides
}

function bool(value: unknown, file: string, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== "boolean") throw new CliError(`${file}: ${path} must be true or false`, 2)
  return value
}

function text_(value: unknown, file: string, path: string, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== "string" || value === "") throw new CliError(`${file}: ${path} must be a non-empty string`, 2)
  return value
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
}

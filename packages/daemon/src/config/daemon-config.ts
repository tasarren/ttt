import { randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { link, open, readFile, unlink } from "node:fs/promises"
import { join } from "node:path"

import { CONFIG_FILES, CliError, errorMessage, isErrno } from "@ttt/core"
import type { ConfigSectionParser, RuntimeSettings, SerializedRuntimeSettings } from "@ttt/core"
import { CONTROL_LIMIT } from "../protocol.ts"
import {
  DEPRECATED_KEYS,
  SECTION_KEYS,
  applySettings,
  configRevisionOf,
  defaultRuntimeSettings,
  parseJsonc,
  readPath,
  serializeRuntimeSettings,
} from "./config-codec.ts"

export interface LoadedDaemonConfig {
  home: string
  file: string | null
  configRevision: string
  settings: RuntimeSettings
  serialized: SerializedRuntimeSettings
  /** Retired keys present in the file: accepted and ignored; `config validate` names them once. */
  deprecated: string[]
  /** Strictly JSON-serializable slices produced by statically registered `configParsers`. */
  moduleSlices: Record<string, unknown>
}

export type LegacyConfigCopy = {
  /** Published `config.jsonc` path, or null when nothing was written. */
  published: string | null
  copied: string[]
  skipped: { key: string; reason: string }[]
  /** Set when the config is published but its staging file could not be removed. */
  stagingCleanupFailure: string | null
}

/** Old settings filenames, highest priority first. Migration input only, never read at runtime. */
const LEGACY_SETTINGS_FILES = ["settings.jsonc", "settings.json"] as const
/** Values the new schema still supports, in reporting order. Retired `boardRoot`/lock keys stay out. */
const LEGACY_KEYS = [
  "readMax",
  "wait.seconds",
  "wait.maxSeconds",
  "wait.maxIdle",
  "capture.lines",
  "capture.maxLines",
  "tmux.inputSettleMs",
  "tmux.postPasteMs",
  "tmux.enterPresses",
  "tmux.postSendMs",
  "tmux.badges",
  "harnesses",
] as const

const NESTED_SECTIONS = {
  wait: SECTION_KEYS.wait,
  capture: SECTION_KEYS.capture,
  tmux: ["inputSettleMs", "postPasteMs", "enterPresses", "postSendMs", "badges"],
} as const

/** Cohesive configuration loader and legacy-settings migrator for the daemon runtime. */
export class DaemonConfig implements LoadedDaemonConfig {
  readonly home: string
  readonly file: string | null
  readonly configRevision: string
  readonly settings: RuntimeSettings
  readonly serialized: SerializedRuntimeSettings
  readonly deprecated: string[]
  readonly moduleSlices: Record<string, unknown>

  constructor(loaded: LoadedDaemonConfig) {
    this.home = loaded.home
    this.file = loaded.file
    this.configRevision = loaded.configRevision
    this.settings = loaded.settings
    this.serialized = loaded.serialized
    this.deprecated = loaded.deprecated
    this.moduleSlices = loaded.moduleSlices
  }

  /** Reads `config.jsonc` then `config.json` once, delegating module sections to static `configParsers`. */
  static async load(home: string, parsers?: ReadonlyMap<string, ConfigSectionParser>): Promise<DaemonConfig> {
    const defaults = defaultRuntimeSettings()
    const found = await readConfigFile(home)
    let settings = defaults
    const moduleSlices: Record<string, unknown> = {}
    if (found !== undefined) {
      const applied = applySettings(defaults, found.file, found.text, parsers)
      settings = applied.settings
      Object.assign(moduleSlices, applied.moduleSlices)
    } else if (parsers !== undefined) {
      // Fill defaults for registered modules even when no config file exists yet.
      for (const [sectionName, parser] of parsers) {
        moduleSlices[sectionName] = parser(undefined, home)
      }
    }
    const deprecated = found
      ? DEPRECATED_KEYS.filter((key) => readPath(parseJsonc(found.file, found.text), [key]) !== undefined)
      : []
    const serialized = serializeRuntimeSettings(settings)
    const configRevision = configRevisionOf(serialized)
    const file = found?.file ?? null
    // Enforce the daemon control response frame cap at preflight so no ready daemon can fail `op: "config"`.
    const frame = JSON.stringify({
      v: 1,
      callId: "0".repeat(36),
      kind: "config",
      home,
      instanceId: "0".repeat(36),
      configRevision,
      file,
      settings: serialized,
    })
    if (Buffer.byteLength(frame) + 1 > CONTROL_LIMIT) {
      throw new CliError(`${file ?? home}: effective configuration exceeds the ${CONTROL_LIMIT}-byte daemon control limit`, 2)
    }
    return new DaemonConfig({ home, file, configRevision, settings, serialized, deprecated, moduleSlices })
  }

  /**
   * Copies supported old setting values into an absent `config.jsonc`. Publication uses an exclusive link,
   * so an existing `config.jsonc`/`config.json` is never replaced.
   */
  static async copyLegacy(home: string): Promise<LegacyConfigCopy> {
    for (const name of CONFIG_FILES) {
      if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) {
        return {
          published: null,
          copied: [],
          skipped: [{ key: "*", reason: `${name} already exists; config left untouched` }],
          stagingCleanupFailure: null,
        }
      }
    }
    const legacy = await readLegacySettings(home)
    if (legacy === null) return { published: null, copied: [], skipped: [], stagingCleanupFailure: null }
    const { file, text } = legacy
    let raw: unknown
    try {
      raw = parseJsonc(file, text)
    } catch(error) {
      return {
        published: null,
        copied: [],
        skipped: [{ key: "*", reason: `unreadable old settings: ${errorMessage(error)}` }],
        stagingCleanupFailure: null,
      }
    }
    const present = LEGACY_KEYS.filter((key) => readPath(raw, key.split(".")) !== undefined)
    const values: Record<string, unknown> = {}
    for (const key of present) values[key] = readPath(raw, key.split("."))
    const skipped: { key: string; reason: string }[] = []
    for (const key of unsupportedKeys(raw)) skipped.push({ key, reason: `${file}: unsupported old setting; not copied` })
    const validate = (keys: string[], defaults = defaultRuntimeSettings()): void => {
      applySettings(defaults, `${file} (legacy copy)`, formatJson(nested(keys, (key) => values[key])))
    }
    const neutral = defaultRuntimeSettings()
    neutral.tmux = { ...neutral.tmux, inputSettleMs: 0, postPasteMs: 0, enterPresses: 1, postSendMs: 0 }
    const scalars = present.filter((key) => {
      try {
        validate([key], neutral)
        return true
      } catch(error) {
        skipped.push({ key, reason: `${errorMessage(error)}; not copied` })
        return false
      }
    })
    let copied: string[] = scalars
    try {
      validate(copied)
    } catch(error) {
      const pacing = copied.filter((key) => key.startsWith("tmux.") && !["tmux.badges", "tmux.enabled"].includes(key))
      const remaining = copied.filter((key) => !pacing.includes(key))
      if (pacing.length === 0 || !safeValidate(validate, remaining)) {
        return {
          published: null,
          copied: [],
          skipped: [...skipped, { key: "*", reason: `${errorMessage(error)}; config not published` }],
          stagingCleanupFailure: null,
        }
      }
      skipped.push({ key: "tmux", reason: `${errorMessage(error)}; coupled pacing group not copied` })
      copied = remaining
    }
    if (copied.length === 0) return { published: null, copied: [], skipped, stagingCleanupFailure: null }
    const result = await publishConfig(home, nested(copied, (key) => values[key]))
    return result.published === null
      ? {
        published: null,
        copied: [],
        skipped: [...skipped, { key: "*", reason: "config.json or config.jsonc appeared during publication; config left untouched" }],
        stagingCleanupFailure: result.stagingCleanupFailure,
      }
      : { published: result.published, copied, skipped, stagingCleanupFailure: result.stagingCleanupFailure }
  }
}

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

async function readLegacySettings(home: string): Promise<{ file: string; text: string } | null> {
  for (const name of LEGACY_SETTINGS_FILES) {
    const file = join(home, name)
    try {
      return { file, text: await readFile(file, "utf8") }
    } catch(error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
  }
  return null
}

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

function safeValidate(validate: (keys: string[]) => void, keys: string[]): boolean {
  try {
    validate(keys)
    return true
  } catch {
    return false
  }
}

function unsupportedKeys(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return []
  const skipped: string[] = []
  for (const [key, value] of Object.entries(raw)) {
    if (!LEGACY_KEYS.some((path) => path === key || path.startsWith(`${key}.`))) {
      skipped.push(key)
      continue
    }
    if (!(key in NESTED_SECTIONS)) continue
    if (typeof value !== "object" || value === null) continue
    const known: readonly string[] = NESTED_SECTIONS[key as keyof typeof NESTED_SECTIONS]
    const inner = value as Record<string, unknown>
    for (const name of Object.keys(inner)) {
      if (!known.includes(name)) skipped.push(`${key}.${name}`)
    }
  }
  return skipped
}

async function publishConfig(home: string, values: Record<string, unknown>): Promise<{ published: string | null; stagingCleanupFailure: string | null }> {
  const target = join(home, "config.jsonc")
  const stage = join(home, `.config.jsonc.${process.pid}.${randomUUID()}.stage`)
  const handle = await open(stage, "wx", 0o600)
  try {
    await handle.writeFile(`${formatJson(values)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  for (const name of CONFIG_FILES) {
    if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined) {
      await unlink(stage)
      return { published: null, stagingCleanupFailure: null }
    }
  }
  let linked = false
  try {
    try {
      await link(stage, target)
    } catch(error) {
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
  try {
    await unlink(stage)
  } catch(error) {
    stagingCleanupFailure = errorMessage(error)
  }
  return { published: target, stagingCleanupFailure }
}

async function flushDirectory(path: string): Promise<void> {
  const handle = await open(path, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

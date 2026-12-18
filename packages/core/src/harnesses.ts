import { assertName } from "./constants.ts"
import { CliError, checkName, errorMessage } from "./errors.ts"
import type { HarnessSettings, ResolvedHarness } from "./types.ts"
import { HarnessName } from "./vocabularies.ts"

/**
 * What ttt knows about a harness (an agent program that runs in a pane): how to start it and
 * which screen line means it accepts input. A shell is not a harness.
 */
export interface HarnessPreset {
  command: string
  /** Matches one screen line once the harness accepts input. */
  ready: RegExp
  /** Screen line meaning this harness is out of tokens; placeholder, matched nowhere yet. */
  limited?: RegExp
  /** Something an operator should know before trusting `ready` blindly. */
  note?: string
}

export const Harness = HarnessName
export type Harness = HarnessName

export const HARNESS_PRESETS: Readonly<Record<HarnessName, HarnessPreset>> = {
  [HarnessName.Claude]: {
    command: "claude",
    ready: /auto mode on|plan mode on|accept edits on|bypass permissions on/,
    note: "a folder with pre-approved permissions asks 'Only proceed if you trust this configuration' first; answer with `ttt tmux press NAME Down` then `Enter`, or start it in a trusted --cwd",
  },
  [HarnessName.OpenCode]: { command: "opencode", ready: /Ask anything\.\.\./ },
  [HarnessName.OpenCode2]: { command: "opencode2", ready: /Ask anything\u2026/ },
  [HarnessName.Codex]: {
    command: "codex",
    ready: /Ask Codex to do anything/,
    note: "a directory Codex has not seen asks 'Do you trust the contents' first; answer with `ttt tmux press NAME Enter` or start it in a trusted --cwd",
  },
}

const KNOWN_HARNESSES: ReadonlySet<string> = new Set(Object.values(HarnessName))

export function harnessPreset(name: string): HarnessPreset | undefined {
  return KNOWN_HARNESSES.has(name) ? HARNESS_PRESETS[name as HarnessName] : undefined
}

export const ENTRY_KEYS = ["bin", "ready", "limited", "default"] as const
const ALLOWED_ENTRY_KEYS: ReadonlySet<string> = new Set(ENTRY_KEYS)

interface ParsedHarnessEntry {
  bin?: string
  ready?: string
  limited?: string
  default?: boolean
}

/** Without a section: every shipped preset is allowed, none is the default. */
export function shippedHarnesses(): HarnessSettings {
  const declared: Record<string, ResolvedHarness> = {}
  for (const [name, preset] of Object.entries(HARNESS_PRESETS)) {
    declared[name] = {
      name,
      bin: preset.command,
      ready: preset.ready,
      ...(preset.limited !== undefined ? { limited: preset.limited } : {}),
      ...(preset.note !== undefined ? { note: preset.note } : {}),
    }
  }
  return { declared, source: "shipped" }
}

function compilePattern(patternText: string, file: string, settingPath: string): RegExp {
  try {
    return new RegExp(patternText)
  } catch(error) {
    throw new CliError(`${file}: ${settingPath} is not a valid regular expression: ${errorMessage(error)}`, 2)
  }
}

// ponytail: plain runtime check keeps `zod` out of `@ttt/core`'s root barrel until TASK-88 moves harnesses to `@ttt/harnesses`.
function parseHarnessEntry(rawEntry: unknown, file: string, entryPath: string): ParsedHarnessEntry {
  if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
    throw new CliError(`${file}: ${entryPath} must be an object`, 2)
  }
  const record = rawEntry as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_ENTRY_KEYS.has(key)) {
      throw new CliError(`${file}: unknown setting "${entryPath}.${key}"`, 2)
    }
  }
  const result: ParsedHarnessEntry = {}
  for (const field of ["bin", "ready", "limited"] as const) {
    const fieldValue = record[field]
    if (fieldValue !== undefined) {
      if (typeof fieldValue !== "string" || fieldValue.length === 0) {
        throw new CliError(`${file}: ${entryPath}.${field} must be a non-empty string`, 2)
      }
      result[field] = fieldValue
    }
  }
  if (record["default"] !== undefined) {
    if (typeof record["default"] !== "boolean") {
      throw new CliError(`${file}: ${entryPath}.default must be true or false`, 2)
    }
    result.default = record["default"]
  }
  return result
}

/**
 * `harnesses` from the settings file. Only declared names are allowed afterwards; a name without a
 * shipped preset must bring `bin` and `ready`; exactly one entry is `default: true`.
 */
export function parseHarnesses(value: unknown, file: string): HarnessSettings {
  if (value === undefined) return shippedHarnesses()
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError(`${file}: harnesses must be an object`, 2)
  }

  const declared: Record<string, ResolvedHarness> = {}
  const defaultNames: string[] = []

  for (const [name, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    const entryPath = `harnesses.${name}`
    checkName(() => { assertName(name, "harness name") }, file)

    const entry = parseHarnessEntry(rawEntry, file, entryPath)
    const preset = harnessPreset(name)
    const bin = entry.bin ?? preset?.command
    if (bin === undefined) {
      throw new CliError(
        `${file}: ${entryPath}.bin is required (no shipped preset for "${name}"; shipped: ${Object.keys(HARNESS_PRESETS).join(", ")})`,
        2,
      )
    }

    const ready = entry.ready !== undefined
      ? compilePattern(entry.ready, file, `${entryPath}.ready`)
      : preset?.ready
    if (ready === undefined) {
      throw new CliError(`${file}: ${entryPath}.ready is required (no shipped preset for "${name}")`, 2)
    }

    const limited = entry.limited !== undefined
      ? compilePattern(entry.limited, file, `${entryPath}.limited`)
      : preset?.limited

    if (entry.default === true) {
      defaultNames.push(name)
    }

    declared[name] = {
      name,
      bin,
      ready,
      ...(limited !== undefined ? { limited } : {}),
      ...(preset?.note !== undefined && entry.ready === undefined ? { note: preset.note } : {}),
    }
  }

  if (Object.keys(declared).length === 0) {
    throw new CliError(`${file}: harnesses declares nothing; remove the section to allow the shipped presets`, 2)
  }
  if (defaultNames.length !== 1) {
    const detail = defaultNames.length === 0
      ? "; set harnesses.NAME.default to true on one of them"
      : `: ${defaultNames.join(", ")}; only one may be`
    throw new CliError(`${file}: harnesses: ${defaultNames.length} marked default${detail}`, 2)
  }

  return {
    declared,
    ...(defaultNames[0] === undefined ? {} : { defaultName: defaultNames[0] }),
    source: file,
  }
}

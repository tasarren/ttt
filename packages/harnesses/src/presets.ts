import { z } from "zod"

import {
  CliError,
  HarnessName,
  assertName,
  checkName,
  errorMessage,
} from "@ttt/core"
import type {
  HarnessSettings,
  ResolvedHarness,
  SerializedHarness,
  SerializedPattern,
} from "@ttt/core"

/**
 * What ttt knows about a harness (an agent program that runs in a pane): how to start it and
 * which screen line means it accepts input. A shell is not a harness.
 */
export interface HarnessPreset {
  command: string
  /** Matches one screen line once the harness accepts input (stored as JSON-serializable `{ source, flags }`). */
  ready: SerializedPattern
  /** Screen line meaning this harness is out of tokens; placeholder, matched nowhere yet. */
  limited?: SerializedPattern
  /** Something an operator should know before trusting `ready` blindly. */
  note?: string
}

export interface SerializedHarnessSettings {
  declared: Record<string, SerializedHarness>
  defaultName: string | null
  source: string
}

export const Harness = HarnessName
export type Harness = HarnessName

export const HARNESS_PRESETS: Readonly<Record<HarnessName, HarnessPreset>> = {
  [HarnessName.Claude]: {
    command: "claude",
    ready: { source: "auto mode on|plan mode on|accept edits on|bypass permissions on", flags: "" },
    note: "a folder with pre-approved permissions asks 'Only proceed if you trust this configuration' first; answer with `ttt tmux press NAME Down` then `Enter`, or start it in a trusted --cwd",
  },
  [HarnessName.OpenCode]: {
    command: "opencode",
    ready: { source: "Ask anything\\.\\.\\.", flags: "" },
  },
  [HarnessName.OpenCode2]: {
    command: "opencode2",
    ready: { source: "Ask anything\u2026", flags: "" },
  },
  [HarnessName.Codex]: {
    command: "codex",
    ready: { source: "Ask Codex to do anything", flags: "" },
    note: "a directory Codex has not seen asks 'Do you trust the contents' first; answer with `ttt tmux press NAME Enter` or start it in a trusted --cwd",
  },
}

const KNOWN_HARNESSES: ReadonlySet<string> = new Set(Object.values(HarnessName))

export const ENTRY_KEYS = ["bin", "ready", "limited", "default"] as const

const HarnessEntrySchema = z.object({
  bin: z.string().min(1).optional(),
  ready: z.string().min(1).optional(),
  limited: z.string().min(1).optional(),
  default: z.boolean().optional(),
}).strict()

const HarnessesSectionSchema = z.record(z.string(), z.unknown())

export function harnessPreset(name: string): HarnessPreset | undefined {
  return KNOWN_HARNESSES.has(name) ? HARNESS_PRESETS[name as HarnessName] : undefined
}

/** Lazily compiles a JSON-serializable `{ source, flags }` regex DTO inside `@ttt/harnesses`. */
export function compileSerializedPattern(pattern: SerializedPattern): RegExp {
  return new RegExp(pattern.source, pattern.flags)
}

function validatePattern(patternText: string, file: string, settingPath: string): SerializedPattern {
  try {
    const compiled = new RegExp(patternText)
    return { source: compiled.source, flags: compiled.flags }
  } catch(error) {
    throw new CliError(`${file}: ${settingPath} is not a valid regular expression: ${errorMessage(error)}`, 2)
  }
}

function formatEntryIssue(issue: z.core.$ZodIssue, file: string, entryPath: string): CliError {
  if (issue.code === "unrecognized_keys" && issue.keys.length > 0) {
    return new CliError(`${file}: unknown setting "${entryPath}.${issue.keys[0]}"`, 2)
  }
  const field = issue.path[0]
  if (field === "default") {
    return new CliError(`${file}: ${entryPath}.default must be true or false`, 2)
  }
  if (field === "bin" || field === "ready" || field === "limited") {
    return new CliError(`${file}: ${entryPath}.${field} must be a non-empty string`, 2)
  }
  return new CliError(`${file}: ${entryPath} must be an object`, 2)
}

/** Without a section: every shipped preset is allowed, none is the default. Strictly JSON-serializable. */
export function shippedHarnessesJson(): SerializedHarnessSettings {
  const declared: Record<string, SerializedHarness> = {}
  for (const [name, preset] of Object.entries(HARNESS_PRESETS)) {
    declared[name] = {
      name,
      bin: preset.command,
      ready: { source: preset.ready.source, flags: preset.ready.flags },
      ...(preset.limited !== undefined ? { limited: { source: preset.limited.source, flags: preset.limited.flags } } : {}),
      ...(preset.note !== undefined ? { note: preset.note } : {}),
    }
  }
  return { declared, defaultName: null, source: "shipped" }
}

/** Without a section: every shipped preset is allowed, with compiled `RegExp` patterns. */
export function shippedHarnesses(): HarnessSettings {
  return hydrateHarnessSettings(shippedHarnessesJson())
}

/**
 * Plugin `configParsers["harnesses"]` validator (Zod v4).
 * Returns strictly JSON-serializable data (`{ source, flags }` regex DTOs, never live `RegExp` instances),
 * preserving `opencode2: { default: true }` preset default inheritance and omitted-section defaults.
 */
export function parseHarnessesJson(value: unknown, file: string): SerializedHarnessSettings {
  if (value === undefined) return shippedHarnessesJson()
  const section = HarnessesSectionSchema.safeParse(value)
  if (!section.success || Array.isArray(value)) {
    throw new CliError(`${file}: harnesses must be an object`, 2)
  }

  const declared: Record<string, SerializedHarness> = {}
  const defaultNames: string[] = []

  for (const [name, rawEntry] of Object.entries(section.data)) {
    const entryPath = `harnesses.${name}`
    checkName(() => { assertName(name, "harness name") }, file)

    const parsedEntry = HarnessEntrySchema.safeParse(rawEntry)
    if (!parsedEntry.success) {
      const firstIssue = parsedEntry.error.issues[0]
      if (firstIssue === undefined) throw new CliError(`${file}: ${entryPath} must be an object`, 2)
      throw formatEntryIssue(firstIssue, file, entryPath)
    }

    const entry = parsedEntry.data
    const preset = harnessPreset(name)
    const bin = entry.bin ?? preset?.command
    if (bin === undefined) {
      throw new CliError(
        `${file}: ${entryPath}.bin is required (no shipped preset for "${name}"; shipped: ${Object.keys(HARNESS_PRESETS).join(", ")})`,
        2,
      )
    }

    const ready = entry.ready !== undefined
      ? validatePattern(entry.ready, file, `${entryPath}.ready`)
      : preset?.ready
    if (ready === undefined) {
      throw new CliError(`${file}: ${entryPath}.ready is required (no shipped preset for "${name}")`, 2)
    }

    const limited = entry.limited !== undefined
      ? validatePattern(entry.limited, file, `${entryPath}.limited`)
      : preset?.limited

    if (entry.default === true) {
      defaultNames.push(name)
    }

    declared[name] = {
      name,
      bin,
      ready: { source: ready.source, flags: ready.flags },
      ...(limited !== undefined ? { limited: { source: limited.source, flags: limited.flags } } : {}),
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
    defaultName: defaultNames[0] ?? null,
    source: file,
  }
}

/** Hydrates serialized harness settings into compiled `RegExp` patterns on demand. */
export function hydrateHarnessSettings(serialized: SerializedHarnessSettings): HarnessSettings {
  const declared: Record<string, ResolvedHarness> = {}
  for (const [name, entry] of Object.entries(serialized.declared)) {
    declared[name] = {
      name: entry.name,
      bin: entry.bin,
      ready: compileSerializedPattern(entry.ready),
      ...(entry.limited !== undefined ? { limited: compileSerializedPattern(entry.limited) } : {}),
      ...(entry.note !== undefined ? { note: entry.note } : {}),
    }
  }
  return {
    declared,
    ...(serialized.defaultName === null ? {} : { defaultName: serialized.defaultName }),
    source: serialized.source,
  }
}

/**
 * `harnesses` from the settings file, compiled to `RegExp` patterns.
 * Only declared names are allowed afterwards; a name without a shipped preset must bring `bin` and `ready`;
 * exactly one entry is `default: true`.
 */
export function parseHarnesses(value: unknown, file: string): HarnessSettings {
  return hydrateHarnessSettings(parseHarnessesJson(value, file))
}

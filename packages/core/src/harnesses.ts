import { z } from "zod"

import { assertName } from "./constants.ts"
import { CliError, checkName, errorMessage } from "./errors.ts"
import type { HarnessSettings, ResolvedHarness } from "./types.ts"
import { HarnessName, HarnessNameSchema } from "./vocabularies.ts"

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

export function harnessPreset(name: string): HarnessPreset | undefined {
  const parsed = HarnessNameSchema.safeParse(name)
  return parsed.success ? HARNESS_PRESETS[parsed.data] : undefined
}

export const ENTRY_KEYS = ["bin", "ready", "limited", "default"] as const

const HarnessEntrySchema = z.strictObject({
  bin: z.string().min(1).optional(),
  ready: z.string().min(1).optional(),
  limited: z.string().min(1).optional(),
  default: z.boolean().optional(),
})

const HarnessSectionSchema = z.record(z.string(), z.unknown())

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

function formatEntryError(error: z.ZodError, file: string, entryPath: string): never {
  const issue = error.issues[0]
  if (issue?.code === "unrecognized_keys") {
    const unknownKey = issue.keys[0] ?? ""
    throw new CliError(`${file}: unknown setting "${entryPath}.${unknownKey}"`, 2)
  }
  const field = issue?.path[0]
  if (field === "default") {
    throw new CliError(`${file}: ${entryPath}.default must be true or false`, 2)
  }
  if (typeof field === "string") {
    throw new CliError(`${file}: ${entryPath}.${field} must be a non-empty string`, 2)
  }
  throw new CliError(`${file}: ${entryPath} must be an object`, 2)
}

/**
 * `harnesses` from the settings file. Only declared names are allowed afterwards; a name without a
 * shipped preset must bring `bin` and `ready`; exactly one entry is `default: true`.
 */
export function parseHarnesses(value: unknown, file: string): HarnessSettings {
  if (value === undefined) return shippedHarnesses()
  const sectionResult = HarnessSectionSchema.safeParse(value)
  if (!sectionResult.success) {
    throw new CliError(`${file}: harnesses must be an object`, 2)
  }

  const declared: Record<string, ResolvedHarness> = {}
  const defaultNames: string[] = []

  for (const [name, rawEntry] of Object.entries(sectionResult.data)) {
    const entryPath = `harnesses.${name}`
    checkName(() => { assertName(name, "harness name") }, file)

    const parsedEntry = HarnessEntrySchema.safeParse(rawEntry)
    if (!parsedEntry.success) {
      formatEntryError(parsedEntry.error, file, entryPath)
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

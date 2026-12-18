import { assertName } from "./constants.ts"
import { CliError, checkName, errorMessage } from "./errors.ts"
import type { HarnessSettings, ResolvedHarness } from "./types.ts"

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

export const Harness = {
  Claude: "claude",
  OpenCode: "opencode",
  OpenCode2: "opencode2",
  Codex: "codex",
} as const
export type Harness = (typeof Harness)[keyof typeof Harness]

export const HARNESS_PRESETS: Readonly<Record<Harness, HarnessPreset>> = {
  [Harness.Claude]: {
    command: "claude",
    ready: /auto mode on|plan mode on|accept edits on|bypass permissions on/,
    note: "a folder with pre-approved permissions asks 'Only proceed if you trust this configuration' first; answer with `ttt tmux press NAME Down` then `Enter`, or start it in a trusted --cwd",
  },
  [Harness.OpenCode]: { command: "opencode", ready: /Ask anything\.\.\./ },
  [Harness.OpenCode2]: { command: "opencode2", ready: /Ask anything\u2026/ },
  [Harness.Codex]: {
    command: "codex",
    ready: /Ask Codex to do anything/,
    note: "a directory Codex has not seen asks 'Do you trust the contents' first; answer with `ttt tmux press NAME Enter` or start it in a trusted --cwd",
  },
}

export function harnessPreset(name: string): HarnessPreset | undefined {
  return Object.hasOwn(HARNESS_PRESETS, name) ? HARNESS_PRESETS[name as Harness] : undefined
}

export const ENTRY_KEYS = ["bin", "ready", "limited", "default"] as const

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

/**
 * `harnesses` from the settings file. Only declared names are allowed afterwards; a name without a
 * shipped preset must bring `bin` and `ready`; exactly one entry is `default: true`.
 */
export function parseHarnesses(value: unknown, file: string): HarnessSettings {
  if (value === undefined) return shippedHarnesses()
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CliError(`${file}: harnesses must be an object`, 2)
  const declared: Record<string, ResolvedHarness> = {}
  const defaults: string[] = []
  for (const [name, raw] of Object.entries(value)) {
    const path = `harnesses.${name}`
    checkName(() => { assertName(name, "harness name") }, file)
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new CliError(`${file}: ${path} must be an object`, 2)
    const entry = raw as Record<string, unknown>
    const unknown = Object.keys(entry).find((key) => !(ENTRY_KEYS as readonly string[]).includes(key))
    if (unknown) throw new CliError(`${file}: unknown setting "${path}.${unknown}"`, 2)
    const preset = harnessPreset(name)
    const bin = optionalText(entry["bin"], file, `${path}.bin`) ?? preset?.command
    if (bin === undefined) throw new CliError(`${file}: ${path}.bin is required (no shipped preset for "${name}"; shipped: ${Object.keys(HARNESS_PRESETS).join(", ")})`, 2)
    const readyText = optionalText(entry["ready"], file, `${path}.ready`)
    let ready = preset?.ready
    if (readyText !== undefined) {
      try {
        ready = new RegExp(readyText)
      } catch(error) {
        throw new CliError(`${file}: ${path}.ready is not a valid regular expression: ${errorMessage(error)}`, 2)
      }
    }
    if (ready === undefined) throw new CliError(`${file}: ${path}.ready is required (no shipped preset for "${name}")`, 2)
    const limitedText = optionalText(entry["limited"], file, `${path}.limited`)
    let limited = preset?.limited
    if (limitedText !== undefined) {
      try {
        limited = new RegExp(limitedText)
      } catch(error) {
        throw new CliError(`${file}: ${path}.limited is not a valid regular expression: ${errorMessage(error)}`, 2)
      }
    }
    const isDefault = entry["default"]
    if (isDefault !== undefined && typeof isDefault !== "boolean") throw new CliError(`${file}: ${path}.default must be true or false`, 2)
    if (isDefault === true) defaults.push(name)
    declared[name] = {
      name,
      bin,
      ready,
      ...(limited !== undefined ? { limited } : {}),
      ...(preset?.note !== undefined && readyText === undefined ? { note: preset.note } : {}),
    }
  }
  if (Object.keys(declared).length === 0) throw new CliError(`${file}: harnesses declares nothing; remove the section to allow the shipped presets`, 2)
  if (defaults.length !== 1) {
    throw new CliError(`${file}: harnesses: ${defaults.length} marked default${defaults.length === 0 ? "; set harnesses.NAME.default to true on one of them" : `: ${defaults.join(", ")}; only one may be`}`, 2)
  }
  return { declared, ...(defaults[0] === undefined ? {} : { defaultName: defaults[0] }), source: file }
}

function optionalText(value: unknown, file: string, path: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value === "") throw new CliError(`${file}: ${path} must be a non-empty string`, 2)
  return value
}

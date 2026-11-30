import { canonicalJson } from "@ttt/board"

import { CliError } from "./cli-error.ts"

/** What `ttt session create --tmux` or `ttt tmux restore` wrote for a session; read back by `doctor` and as `save` defaults. */
export interface SessionRecord {
  version: 1
  session: string
  profile: string
  /** Absolute path to the ttt executable the normalize hook calls; `doctor` verifies it exists. */
  hookBin: string
  /** Layout the session was created from, when any. */
  layout?: string
  createdAt: string
}

export function parseSessionRecordText(text: string, path: string): SessionRecord {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch(error) {
    throw new CliError(`${path}: ${error instanceof Error ? error.message : String(error)}`, 2)
  }
  return parseSessionRecord(raw, path)
}

export function serializeSessionRecord(record: SessionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`
}

export function sessionRecordData(record: SessionRecord): string {
  return canonicalJson(record)
}

function parseSessionRecord(raw: unknown, path: string): SessionRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new CliError(`${path}: must be an object`, 2)
  const record = raw as Record<string, unknown>
  if (record["version"] !== 1) throw new CliError(`${path}: version must be 1`, 2)
  const text = (key: string): string => {
    const value = record[key]
    if (typeof value !== "string" || value === "") throw new CliError(`${path}: ${key} must be a non-empty string`, 2)
    return value
  }
  const layout = record["layout"]
  if (layout !== undefined && (typeof layout !== "string" || layout === "")) throw new CliError(`${path}: layout must be a non-empty string`, 2)
  return {
    version: 1,
    session: text("session"),
    profile: text("profile"),
    hookBin: text("hookBin"),
    ...(typeof layout === "string" ? { layout } : {}),
    createdAt: text("createdAt"),
  }
}

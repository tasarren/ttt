import { canonicalJson } from "../constants.ts"
import { CliError, errorMessage } from "../errors.ts"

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

export function parseSessionRecordText(text: string, filePath: string): SessionRecord {
  let rawRecord: unknown
  try {
    rawRecord = JSON.parse(text)
  } catch(error) {
    throw new CliError(`${filePath}: ${errorMessage(error)}`, 2)
  }
  return parseSessionRecord(rawRecord, filePath)
}

export function serializeSessionRecord(record: SessionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`
}

export function sessionRecordData(record: SessionRecord): string {
  return canonicalJson(record)
}

function requiredString(record: Record<string, unknown>, field: string, filePath: string): string {
  const value = record[field]
  if (typeof value !== "string" || value.length === 0) {
    throw new CliError(`${filePath}: ${field} must be a non-empty string`, 2)
  }
  return value
}

// ponytail: plain runtime check keeps `zod` out of `@ttt/core`'s root barrel (TASK-90/92 can relocate to owning package).
function parseSessionRecord(rawRecord: unknown, filePath: string): SessionRecord {
  if (typeof rawRecord !== "object" || rawRecord === null || Array.isArray(rawRecord)) {
    throw new CliError(`${filePath}: must be an object`, 2)
  }
  const record = rawRecord as Record<string, unknown>
  if (record["version"] !== 1) {
    throw new CliError(`${filePath}: version must be 1`, 2)
  }
  const session = requiredString(record, "session", filePath)
  const profile = requiredString(record, "profile", filePath)
  const hookBin = requiredString(record, "hookBin", filePath)
  const createdAt = requiredString(record, "createdAt", filePath)
  const layout = record["layout"]
  if (layout !== undefined && (typeof layout !== "string" || layout.length === 0)) {
    throw new CliError(`${filePath}: layout must be a non-empty string`, 2)
  }

  return {
    version: 1,
    session,
    profile,
    hookBin,
    ...(layout !== undefined ? { layout } : {}),
    createdAt,
  }
}

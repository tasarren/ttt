import { z } from "zod"

import { canonicalJson } from "../constants.ts"
import { CliError, errorMessage } from "../errors.ts"

const SessionRecordSchema = z.object({
  version: z.literal(1),
  session: z.string().min(1),
  profile: z.string().min(1),
  hookBin: z.string().min(1),
  layout: z.string().min(1).optional(),
  createdAt: z.string().min(1),
})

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

function parseSessionRecord(rawRecord: unknown, filePath: string): SessionRecord {
  const parsed = SessionRecordSchema.safeParse(rawRecord)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path[0]
    if (field === "version") {
      throw new CliError(`${filePath}: version must be 1`, 2)
    }
    if (typeof field === "string") {
      throw new CliError(`${filePath}: ${field} must be a non-empty string`, 2)
    }
    throw new CliError(`${filePath}: must be an object`, 2)
  }

  const data = parsed.data
  return {
    version: data.version,
    session: data.session,
    profile: data.profile,
    hookBin: data.hookBin,
    ...(data.layout !== undefined ? { layout: data.layout } : {}),
    createdAt: data.createdAt,
  }
}

import { randomUUID } from "node:crypto"

import type { RecordsRequestV1, SavedLayout, SavedSessionRecord } from "@ttt/board"

import { CliError } from "../cli-error.ts"
import { startDaemon } from "../daemon/start.ts"
import { daemonSettings } from "../settings.ts"
import { DaemonConnection } from "./connection.ts"

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** One records call without the frame envelope the connection adds. */
export type RecordRequest = DistributiveOmit<RecordsRequestV1, "v" | "recordsVersion" | "callId">
export type RecordCall = (request: RecordRequest) => Promise<unknown>

/** A daemon refusal about saved state. The code stays available for the command that knows the name. */
export class RecordRefusal extends CliError {
  readonly code: string

  constructor(code: string) {
    super(messageFor(code), code === "REVISION_CONFLICT" ? 1 : 2)
    this.name = "RecordRefusal"
    this.code = code
  }
}

function messageFor(code: string): string {
  switch (code) {
    case "NOT_FOUND": return "no saved record with that name"
    case "REVISION_CONFLICT": return "the saved record changed; read it again, or pass --force to replace it"
    case "INVALID_RECORD": return "the daemon refused the saved record as invalid"
    default: return `daemon refused the saved-record operation: ${code}`
  }
}

/**
 * Run records calls through the daemon: it is the sole application-store owner. The caller owns no DB
 * handle and no tmux object. A failed start or an unready store refuses before any record changes.
 */
export async function withRecords<T>(binPath: string, run: (call: RecordCall) => Promise<T>): Promise<T> {
  const settings = await daemonSettings()
  const status = await startDaemon({ home: settings.home, configRevision: settings.configRevision, binPath })
  if (!("application" in status) || status.application.kind !== "ready") {
    const code = "application" in status && status.application.kind === "unavailable" ? status.application.code : "STARTING"
    if (code === "MIGRATION_REQUIRED") throw new CliError("this home has JSON history and no application store; run ttt migrate first (MIGRATION_REQUIRED)", 4)
    throw new CliError(`daemon application store is not ready: ${code}`, 4)
  }
  const connection = await DaemonConnection.open(status.home)
  try {
    return await run(async(request) => {
      const outcome = await connection.call({ type: "records", request: { ...request, v: 1, recordsVersion: 1, callId: randomUUID() } as RecordsRequestV1 })
      if (outcome.kind === "records") return outcome.result
      if (outcome.kind === "error") throw new RecordRefusal(outcome.code)
      throw new CliError("daemon returned an unexpected records outcome", 4)
    })
  } finally { connection.close() }
}

export async function readLayout(call: RecordCall, name: string): Promise<SavedLayout | undefined> {
  try {
    return ((await call({ op: "layout.get", input: { name } })) as { layout: SavedLayout }).layout
  } catch(error) {
    if (error instanceof RecordRefusal && error.code === "NOT_FOUND") return undefined
    throw error
  }
}

export async function readSessionRecord(call: RecordCall, session: string): Promise<SavedSessionRecord | undefined> {
  try {
    return ((await call({ op: "record.get", input: { session } })) as { record: SavedSessionRecord }).record
  } catch(error) {
    if (error instanceof RecordRefusal && error.code === "NOT_FOUND") return undefined
    throw error
  }
}

export async function layoutNames(call: RecordCall): Promise<string[]> {
  const result = (await call({ op: "layout.list", input: {} })) as { layouts: SavedLayout[] }
  return result.layouts.map((layout) => layout.name)
}

/** Create, or replace at the revision we just read. A racing write still refuses instead of overwriting it. */
export async function saveLayout(call: RecordCall, name: string, input: { content: string; data: string; sourceSession?: string }, force: boolean): Promise<SavedLayout> {
  const current = force ? await readLayout(call, name) : undefined
  return ((await call({ op: "layout.put", input: { name, version: 1, content: input.content, data: input.data,
    ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
    ...(current === undefined ? {} : { expectedRevision: current.revision }) } })) as { layout: SavedLayout }).layout
}

export async function saveSessionRecord(call: RecordCall, session: string, input: { content: string; data: string }, force: boolean): Promise<SavedSessionRecord> {
  const current = force ? await readSessionRecord(call, session) : undefined
  return ((await call({ op: "record.put", input: { session, version: 1, content: input.content, data: input.data,
    ...(current === undefined ? {} : { expectedRevision: current.revision }) } })) as { record: SavedSessionRecord }).record
}

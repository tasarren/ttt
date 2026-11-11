import { randomUUID } from "node:crypto"

import type { DirectoryDataV1, QueryV1 } from "@ttt/board"

import { CliError } from "../cli-error.ts"
import { DaemonConnection } from "../client/connection.ts"
import { startDaemon } from "../daemon/start.ts"
import { daemonSettings } from "../settings.ts"

/**
 * One receipt-neutral directory read through the shared owner. A daemon that cannot serve this
 * home refuses before the query; the caller never opens the application store itself.
 */
export async function readDirectory(binPath: string, session: string | null): Promise<DirectoryDataV1> {
  const settings = await daemonSettings()
  const status = await startDaemon({ home: settings.home, configRevision: settings.configRevision, binPath })
  if (!("application" in status) || status.application.kind !== "ready") {
    const code = "application" in status && status.application.kind === "unavailable" ? status.application.code : "STARTING"
    if (code === "MIGRATION_REQUIRED") throw new CliError("this home has JSON history and no application store; run ttt migrate first (MIGRATION_REQUIRED)", 4)
    throw new CliError(`daemon application store is not ready: ${code}`, 4)
  }
  const connection = await DaemonConnection.open(status.home)
  try {
    const query: QueryV1 = { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: status.application.incarnation,
      op: "directory", input: { session } }
    const outcome = await connection.call({ type: "query", query })
    if (outcome.kind !== "result") throw new CliError(outcome.kind === "error" ? outcome.code : "directory query failed", outcome.kind === "error" ? 1 : 4)
    return (outcome.result as { data: DirectoryDataV1 }).data
  } finally { connection.close() }
}

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { DaemonConnection } from "../client/connection.ts"
import { retrySaved } from "../client/invoke.ts"
import { RecoveryOutput } from "../client/output.ts"
import { RecoveryStore } from "../client/recovery.ts"
import type { SavedRequest } from "../client/recovery.ts"
import { daemonStatus, startDaemon } from "../daemon/start.ts"
import type { DaemonStatus } from "../daemon/start.ts"
import { isUuid } from "../protocol.ts"
import { daemonHome, daemonSettings } from "../settings.ts"

const USAGE = `usage: ttt recover list [--max N] [--after CURSOR] [--json]
       ttt recover show REQUEST_ID [--incarnation ID] [--json]
       ttt recover retry REQUEST_ID [--incarnation ID] [--json]
list reads local pending records only. show observes an already reachable daemon.
retry requires the original envelope and may start the daemon. It accepts no replacement input.
Output uses JSON records. Stream body-chunk records precede the final validated result;
chunks alone do not prove complete output. Failed output retains local recovery records.`

export async function recover(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === undefined || ["--help", "-h", "help"].includes(command)) {
    if (args.length > 0) throw usageError(USAGE)
    process.stdout.write(`${USAGE}\n`)
    return
  }
  if (command !== "list" && command !== "show" && command !== "retry") throw usageError(USAGE)
  const { values, positionals } = parseCommandArgs(args, { json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    max: { type: "string" }, after: { type: "string" }, incarnation: { type: "string" } })
  if (command === "list" ? values.incarnation !== undefined : values.max !== undefined || values.after !== undefined) throw usageError(USAGE)
  if (values.help) { process.stdout.write(`${USAGE}\n`); return }
  if (command === "list" ? positionals.length !== 0 : positionals.length !== 1 || !isUuid(positionals[0])) throw usageError(USAGE)
  const store = await RecoveryStore.open(daemonHome())
  const output = new RecoveryOutput(process.stdout)
  try {
    if (command === "list") {
      await output.write(`${JSON.stringify(await store.list({ ...values.max === undefined ? {} : { max: Number(values.max) },
        ...values.after === undefined ? {} : { after: values.after } }))}\n`)
      return
    }
    const requestId = positionals[0]!
    const incarnation = values.incarnation
    if (incarnation !== undefined && !isUuid(incarnation)) throw usageError("--incarnation must be a canonical UUID")
    if (command === "show") { await show({ store, output, requestId, incarnation }); return }
    const saved = await store.select(requestId, incarnation)
    if (saved === null) throw new CliError(`no valid local envelope for ${requestId}; retry cannot infer input`, 2)
    await store.confirm(saved)
    const status = await startDaemon({ ...await daemonSettings(), home: store.home, binPath })
    requireReady(status, saved.request.incarnation)
    const connection = await DaemonConnection.open(status.home)
    try { await retrySaved({ store, connection, output, saved }) } finally { connection.close() }
  } finally { output.close() }
}

function requireReady(status: DaemonStatus, incarnation: string): void {
  if (!("application" in status) || status.state !== "ready" || status.application.kind !== "ready") throw new CliError("daemon application unavailable before dispatch", 4)
  if (status.api.min > 1 || status.api.max < 1) throw new CliError("daemon messaging API incompatible", 4)
  if (status.application.incarnation !== incarnation) throw new CliError("STORE_INCARNATION_MISMATCH; saved request retained", 4)
}

/** Result-only server dispositions of `recover show`. Each comes from the step that produced it. */
type ServerView =
  | { kind: "retained"; outcome: string; empty: boolean; result: unknown; nextRequestId: string | null }
  | { kind: "absent" }
  | { kind: "rejected"; code: string }
  | { kind: "incarnation-mismatch"; current: string }
  | { kind: "incompatible"; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "not-queried"; reason: string }

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

async function show(options: { store: RecoveryStore; output: RecoveryOutput; requestId: string; incarnation: string | undefined }): Promise<void> {
  const { store, output, requestId } = options
  let saved: SavedRequest | null = null
  let localError: string | null = null
  try { saved = await store.select(requestId, options.incarnation) } catch(error) { localError = message(error) }
  const local = localError !== null ? { kind: "invalid", reason: localError } : saved === null ? { kind: "absent" } : { kind: "pending", request: saved.request }
  let incarnation = options.incarnation ?? saved?.request.incarnation ?? null
  const server = await (async(): Promise<ServerView> => {
    if (localError !== null && incarnation === null) return { kind: "not-queried", reason: "invalid or ambiguous local record; specify --incarnation for result-only inspection" }
    let status: DaemonStatus
    try { status = await daemonStatus(store.home) } catch(error) { return { kind: "unavailable", reason: message(error) } }
    if (!("application" in status) || status.state !== "ready" || status.application.kind !== "ready") {
      return { kind: "unavailable", reason: "application" in status && status.application.kind === "unavailable" ? status.application.code : `daemon ${status.state}` }
    }
    if (status.api.min > 1 || status.api.max < 1) return { kind: "incompatible", reason: "daemon messaging API range excludes version 1" }
    incarnation ??= status.application.incarnation
    if (status.application.incarnation !== incarnation) return { kind: "incarnation-mismatch", current: status.application.incarnation }
    let connection: DaemonConnection
    try { connection = await DaemonConnection.open(status.home) } catch(error) { return { kind: "unavailable", reason: message(error) } }
    let outputError: Error | undefined
    try {
      const found = await connection.call({ type: "lookup", requestId, incarnation,
        request: saved === null ? null : saved.registration === null ? saved.request : { ...saved.request, registration: saved.registration } },
      async(messageId, bytes) => {
        try { await output.body(messageId, bytes) } catch(error) { outputError ??= error instanceof Error ? error : new Error(String(error)); throw error }
      })
      switch (found.kind) {
        case "missing": return { kind: "absent" }
        case "wake": return { kind: "incompatible", reason: "wake frame for a lookup" }
        case "error":
          switch (found.code) {
            case "STORE_INCARNATION_MISMATCH": return { kind: "incarnation-mismatch", current: "unknown" }
            case "INCOMPATIBLE_RESULT": return { kind: "incompatible", reason: found.code }
            default: return { kind: "rejected", code: found.code }
          }
        case "records": return { kind: "rejected", code: "INVALID_RESPONSE" }
        case "result": {
          const data = (found.result as { op: string; data: { empty?: unknown } })
          return { kind: "retained", outcome: found.outcome, empty: data.op === "read" && data.data.empty === true, result: found.result, nextRequestId: found.nextRequestId }
        }
      }
    } catch(error) {
      // Failed stdout is not a server disposition: nothing more can be reported.
      if (outputError !== undefined) throw outputError
      // Exit 4 is a frame this client refused to accept; other failures leave the server outcome unknown.
      return error instanceof CliError && error.exitCode === 4 ? { kind: "incompatible", reason: error.message } : { kind: "unavailable", reason: message(error) }
    } finally { connection.close() }
  })()
  await output.write(`${JSON.stringify({ v: 1, requestId, incarnation, local, server })}\n`)
}

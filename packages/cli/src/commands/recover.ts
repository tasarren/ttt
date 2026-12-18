import { CliError, errorMessage, parseCommandArgs, usageError } from "@ttt/core"
import { RecoveryOutput, RecoveryStore, connectDaemon, invokeWithRecovery } from "@ttt/daemon-client"
import type { SavedRequest } from "@ttt/daemon-client"
import { daemonHome, daemonStatus, isUuid, socketPath, startDaemon } from "@ttt/daemon"
import type { DaemonStatus } from "@ttt/daemon"

const USAGE = `usage: ttt recover list [--max N] [--after CURSOR] [--json]
       ttt recover show REQUEST_ID [--incarnation ID] [--json]
       ttt recover retry REQUEST_ID [--incarnation ID] [--json]
list reads local pending records only. show observes an already reachable daemon.
retry requires the original envelope and may start the daemon. It accepts no replacement input.
Output uses JSON records. Stream body-chunk records precede the final validated result;
chunks alone do not prove complete output. Failed output retains local recovery records.`

async function findSaved(store: RecoveryStore, requestId: string, incarnation?: string): Promise<SavedRequest | null> {
  if (incarnation !== undefined) {
    try {
      return await store.read(incarnation, requestId)
    } catch {
      return null
    }
  }
  const page = await store.list(1000)
  const invalidMatch = page.items.find((item) => item.condition === "invalid" && item.path.endsWith(`/${requestId}.json`))
  if (invalidMatch !== undefined) throw new CliError(invalidMatch.reason ?? "invalid local record", 2)
  const matches = page.items.filter((item) => item.condition === "pending" && item.requestId === requestId && item.incarnation !== null)
  if (matches.length === 0) return null
  if (matches.length > 1) throw new CliError(`multiple pending records match ${requestId}; specify --incarnation`, 2)
  return store.read(matches[0]!.incarnation!, requestId)
}

export async function recover(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === undefined || ["--help", "-h", "help"].includes(command)) {
    if (args.length > 0) throw usageError(USAGE)
    process.stdout.write(`${USAGE}\n`)
    return
  }
  if (command !== "list" && command !== "show" && command !== "retry") throw usageError(USAGE)
  const { values, positionals } = parseCommandArgs(args, {
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    max: { type: "string" },
    after: { type: "string" },
    incarnation: { type: "string" },
  })
  if (command === "list" ? values.incarnation !== undefined : values.max !== undefined || values.after !== undefined) throw usageError(USAGE)
  if (values.help) { process.stdout.write(`${USAGE}\n`); return }
  if (command === "list" ? positionals.length !== 0 : positionals.length !== 1 || !isUuid(positionals[0])) throw usageError(USAGE)
  const store = await RecoveryStore.open(daemonHome())
  const output = new RecoveryOutput(process.stdout)
  try {
    if (command === "list") {
      const limit = values.max === undefined ? 100 : Number(values.max)
      await output.write(`${JSON.stringify(await store.list(limit, values.after))}\n`)
      return
    }
    const requestId = positionals[0]!
    const incarnation = values.incarnation
    if (incarnation !== undefined && !isUuid(incarnation)) throw usageError("--incarnation must be a canonical UUID")
    if (command === "show") {
      await show({ store, output, requestId, incarnation })
      return
    }
    const saved = await findSaved(store, requestId, incarnation)
    if (saved === null) throw new CliError(`no valid local envelope for ${requestId}; retry cannot infer input`, 2)
    const status = await startDaemon({ home: store.home, binPath })
    requireReady(status, saved.request.incarnation)
    const client = await connectDaemon({ kind: "unix", socketPath: socketPath(status.home) })
    try {
      await invokeWithRecovery({
        client,
        store,
        request: saved.request,
        registration: saved.registration,
        saved,
        output,
        render: (reply) => `${JSON.stringify({ v: 1, kind: "result", outcome: reply.outcome, result: reply.result, nextRequestId: reply.nextRequestId })}\n`,
        sink: (messageId, bytes) => output.body(messageId, bytes),
      })
    } finally {
      await client.close()
    }
  } finally {
    output.close()
  }
}

function requireReady(status: DaemonStatus, incarnation: string): void {
  if (!("application" in status) || status.state !== "ready" || status.application.kind !== "ready") {
    throw new CliError("daemon application unavailable before dispatch", 4)
  }
  if (status.api.min > 1 || status.api.max < 1) throw new CliError("daemon messaging API incompatible", 4)
  if (status.application.incarnation !== incarnation) throw new CliError("STORE_INCARNATION_MISMATCH; saved request retained", 4)
}

async function show(options: { store: RecoveryStore; output: RecoveryOutput; requestId: string; incarnation: string | undefined }): Promise<void> {
  const { store, output, requestId } = options
  let saved: SavedRequest | null = null
  let localError: string | null = null
  try { saved = await findSaved(store, requestId, options.incarnation) } catch(error) { localError = errorMessage(error) }
  const local = localError !== null ? { kind: "invalid", reason: localError } : saved === null ? { kind: "absent" } : { kind: "pending", request: saved.request }
  let incarnation = options.incarnation ?? saved?.request.incarnation ?? null
  let server: Record<string, unknown>
  if (localError !== null && incarnation === null) {
    server = { kind: "not-queried", reason: "invalid or ambiguous local record; specify --incarnation for result-only inspection" }
  } else {
    let status: DaemonStatus
    try {
      status = await daemonStatus(store.home)
      if (!("application" in status) || status.state !== "ready" || status.application.kind !== "ready") {
        server = { kind: "unavailable", reason: "application" in status && status.application.kind === "unavailable" ? status.application.code : `daemon ${status.state}` }
      } else {
        incarnation ??= status.application.incarnation
        if (status.application.incarnation !== incarnation) {
          server = { kind: "incarnation-mismatch", current: status.application.incarnation }
        } else {
          const client = await connectDaemon({ kind: "unix", socketPath: socketPath(status.home) })
          try {
            const found = await client.lookup(incarnation, requestId, (messageId, bytes) => output.body(messageId, bytes))
            if (found.kind === "missing") {
              server = { kind: "absent" }
            } else {
              const data = found.result as { op: string; data: { empty?: unknown } }
              server = {
                kind: "retained",
                outcome: found.outcome,
                empty: data.op === "read" && data.data.empty === true,
                result: found.result,
                nextRequestId: found.nextRequestId,
              }
            }
          } finally {
            await client.close()
          }
        }
      }
    } catch(error) {
      server = { kind: "unavailable", reason: errorMessage(error) }
    }
  }
  await output.write(`${JSON.stringify({ v: 1, requestId, incarnation, local, server })}\n`)
}

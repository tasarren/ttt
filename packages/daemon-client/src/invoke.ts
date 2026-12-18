import type { BodySink, DaemonClient, OperationReply, RegistrationV1, RequestV1 } from "@ttt/core"

import { RecoveryOutput } from "./output.ts"
import { RecoveryStore, recordRef } from "./recovery.ts"
import type { SavedRequest } from "./recovery.ts"

export interface InvokeOptions {
  client: DaemonClient
  store: RecoveryStore
  request: RequestV1
  registration?: RegistrationV1 | null
  /** Already-published envelope (used by `recover retry` so it never re-publishes). */
  saved?: SavedRequest
  output?: RecoveryOutput
  render?: (reply: OperationReply) => string | Promise<string>
  sink?: BodySink
}

/**
 * Durable mutation invocation: persists the canonical request envelope before dispatch (unless already `saved`),
 * renders complete output, and removes the envelope only after output succeeds.
 */
export async function invokeWithRecovery(options: InvokeOptions): Promise<OperationReply> {
  const saved = options.saved ?? await options.store.publish(options.request, options.registration ?? null)
  const ref = recordRef(saved)
  const wireRequest = saved.registration === null
    ? saved.request
    : { ...saved.request, registration: saved.registration }
  const reply = await options.client.execute(wireRequest, options.sink)
  if (options.output !== undefined && options.render !== undefined) {
    const rendered = await options.render(reply)
    if (rendered !== "") await options.output.write(rendered)
  }
  await options.store.remove(ref)
  return reply
}

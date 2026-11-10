import { OperationCode } from "@ttt/board"
import type { RegistrationClaimV1, TmuxServerEvidenceV1 } from "@ttt/board"

import type { ApiOutcome, BodySink, ClaimedRequest, DaemonConnection } from "./connection.ts"

/**
 * Execute a claim-carrying request and, when the daemon reports an unverified same-boot generation,
 * retry once with the client's absence proof. `verifyAbsent` must inspect `/proc` through the tmux
 * inventory; a false answer keeps the original refusal. The proof is attached to every claim: the
 * board only accepts it for the claim whose stored server generation it names.
 */
export async function executeWithAbsenceProof(options: {
  connection: DaemonConnection
  request: ClaimedRequest
  sink: BodySink
  verifyAbsent: (server: TmuxServerEvidenceV1) => Promise<boolean>
}): Promise<ApiOutcome> {
  const first = await options.connection.call({ type: "execute", request: options.request }, options.sink)
  const stale = first.kind === "error" ? first.detail : undefined
  const registration = options.request.registration
  if (first.kind !== "error" || first.code !== OperationCode.IdentityUncertain || stale === undefined || registration === undefined) return first
  if (!await options.verifyAbsent(stale)) return first
  const disprove = (claim: RegistrationClaimV1): RegistrationClaimV1 => ({ ...claim, absence: stale })
  const retried: ClaimedRequest = {
    ...options.request,
    registration: { actor: disprove(registration.actor), targets: registration.targets.map((target) => ({ ...target, claim: disprove(target.claim) })) },
  }
  return options.connection.call({ type: "execute", request: retried }, options.sink)
}

import { randomUUID } from "node:crypto"

import {
  CliError,
  NAME_RE,
  OperationError,
  RuntimeBindingKind,
  errorMessage,
} from "@ttt/core"
import type {
  ActorRef,
  BodySink,
  OperationReply,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  TmuxServerEvidenceV1,
} from "@ttt/core"
import { recordRef } from "@ttt/daemon-client"
import type { SavedRequest } from "@ttt/daemon-client"

import { directory, directoryOf, openApi } from "./cli-context.ts"
import type { Api, CliContext } from "./cli-context.ts"

const NAMES_HINT = "names may have changed: run ttt tmux tree"

export interface ResolvedTargets {
  refs: ActorRef[]
  claims: { position: number; claim: RegistrationClaimV1 }[]
}

export async function resolveTargets(ctx: CliContext, names: string[]): Promise<ResolvedTargets> {
  const refs: ActorRef[] = []
  const claims: { position: number; claim: RegistrationClaimV1 }[] = []
  for (const name of names) {
    const { session: qualified, teammate } = splitTarget(name)
    const targetSession = qualified ?? ctx.session
    if (targetSession.toLowerCase() === ctx.session.toLowerCase() && teammate.toLowerCase() === ctx.senderName.toLowerCase()) {
      throw new CliError("refusing to send a message to yourself", 1)
    }
    const found = targetSession.toLowerCase() === ctx.session.toLowerCase()
      ? await directory(ctx)
      : await directoryOf(ctx, targetSession)
    const session = found.sessions.find((item) => item.key === targetSession.toLowerCase())
    const existing = session === undefined
      ? undefined
      : found.teammates.find((item) => item.sessionId === session.id && item.key === teammate.toLowerCase())
    if (existing !== undefined) {
      refs.push({ sessionId: existing.sessionId, teammateId: existing.id })
      continue
    }
    const renamed = session === undefined
      ? undefined
      : found.teammates.find((item) => item.sessionId === session.id && item.previousName?.toLowerCase() === teammate.toLowerCase())
    if (renamed !== undefined) throw new CliError(`RENAMED: ${teammate} is now ${renamed.name} (${renamed.id}); nothing was sent`, 1)
    throw new CliError(`unknown target: ${name}; ${NAMES_HINT}`, 1)
  }
  return { refs, claims }
}

function splitTarget(name: string): { session: string | null; teammate: string } {
  const at = name.indexOf(":")
  if (at < 0) return { session: null, teammate: name }
  const session = name.slice(0, at)
  const teammate = name.slice(at + 1)
  if (!session || !teammate || teammate.includes(":") || !NAME_RE.test(session) || !NAME_RE.test(teammate)) {
    throw new CliError(`invalid target: ${name}`, 2)
  }
  return { session, teammate }
}

export function registrationOf(ctx: CliContext, targets: ResolvedTargets | null = null): RegistrationV1 | undefined {
  const claims = targets?.claims ?? []
  if (ctx.claim === null) return undefined
  return { actor: ctx.claim, targets: claims }
}

export function requestOf(api: Api, op: RequestV1["op"], input: unknown): RequestV1 {
  return {
    v: 1,
    inputVersion: 1,
    resultVersion: 1,
    requestId: randomUUID(),
    incarnation: api.incarnation,
    configRevision: api.configRevision,
    caller: { mode: "explicit" },
    op,
    input,
  } as RequestV1
}

export interface Executed {
  outcome: {
    kind: "result"
    outcome: "committed" | "replay"
    requestId: string
    incarnation: string
    result: OperationReply["result"]
    nextRequestId: string | null
  }
  bodies: Map<string, string>
  saved: SavedRequest
  complete: () => Promise<void>
}

export async function execute(ctx: CliContext, request: RequestV1, registration?: RegistrationV1): Promise<Executed> {
  const api = await openApi(ctx)
  const bodies = new Map<string, string>()
  const sink: BodySink = (messageId, bytes) => {
    bodies.set(messageId, (bodies.get(messageId) ?? "") + new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  }
  const saved = await api.store.publish(request, registration ?? null)
  const complete = async(): Promise<void> => {
    await api.store.remove(recordRef(saved))
  }
  const call = async(claimed: RequestV1 & { registration?: RegistrationV1 }): Promise<OperationReply> => {
    try {
      return await api.connection.execute(claimed, sink)
    } catch(error) {
      if (error instanceof OperationError) throw error
      throw new CliError(`request ${request.requestId} outcome unknown; inspect with: ttt recover show ${request.requestId} (${errorMessage(error)})`, 3)
    }
  }
  let reply: OperationReply
  try {
    reply = await call(registration === undefined ? request : { ...request, registration })
  } catch(error) {
    if (
      error instanceof OperationError
      && error.code === "IDENTITY_UNCERTAIN"
      && error.detail !== undefined
      && registration !== undefined
    ) {
      const stale = error.detail as TmuxServerEvidenceV1
      const provider = ctx.registry.bindingProvider(RuntimeBindingKind.Tmux)
      const absent = provider?.isGone !== undefined
        ? await provider.isGone({ kind: RuntimeBindingKind.Tmux, descriptor: JSON.stringify({ server: stale, session: {}, pane: {} }) }).catch(() => false)
        : false
      if (absent) {
        const proven = (claim: RegistrationClaimV1): RegistrationClaimV1 => ({ ...claim, absence: stale })
        reply = await call({
          ...request,
          registration: {
            actor: proven(registration.actor),
            targets: registration.targets.map((target) => ({ ...target, claim: proven(target.claim) })),
          },
        })
      } else {
        await complete()
        throw new CliError(error.code, 1)
      }
    } else if (error instanceof OperationError) {
      await complete()
      throw new CliError(error.code, 1)
    } else {
      throw error
    }
  }
  return {
    outcome: {
      kind: "result",
      outcome: reply.outcome,
      requestId: request.requestId,
      incarnation: request.incarnation,
      result: reply.result,
      nextRequestId: reply.nextRequestId,
    },
    bodies,
    saved,
    complete,
  }
}

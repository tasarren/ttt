import { randomUUID } from "node:crypto"

import { CliError, TTT_VERSION, pickSession } from "@ttt/core"
import type { CommandContext, RecordsClient, RegistrationClaimV1, Settings } from "@ttt/core"

import { Tmux } from "../index.ts"
import type { TmuxContext } from "../index.ts"

/**
 * What `ttt tmux` verbs need. Lighter than a mail command: no sender identity, and it works outside tmux
 * (setup creates the session that does not exist yet). `--session` alone is accepted because no mailbox is involved.
 */
export interface TmuxVerbContext {
  settings: Settings
  /** Saved layouts and session records, through the daemon. */
  records: RecordsClient
  /** Registers a pane this verb created as its own teammate (`register` operation, never retained). */
  register: (claim: RegistrationClaimV1) => Promise<void>
  /** Binds a newly created tmux session to its board session (`session-create` operation, never retained). */
  bindSession: (name: string, claim: RegistrationClaimV1) => Promise<string>
  tmux: Tmux
  /** `--session`, else the `pickSession` order down to the project name. */
  session: string
  /** Our own pane and window when detectable; undefined outside tmux. */
  self: TmuxContext | undefined
  /** Path of this executable, used to build the normalize hook command. */
  binPath: string
  /** The running ttt's version, for skill freshness checks. */
  version: string
}

/** Builds the verb context from the shared command context the composition root resolved. */
export async function createTmuxContext(ctx: CommandContext, sessionOverride: string | undefined): Promise<TmuxVerbContext> {
  const { records, client } = ctx
  if (records === null || client === null) throw new CliError("ttt tmux needs the daemon (no records client)", 4)
  const tmux = new Tmux(ctx.settings.tmux)
  await tmux.requireVersion()
  // Outside tmux there is nothing to detect; `setup` is expected to run from there.
  const detected = await tmux.identity.detect(ctx.settings.currentPane).catch(() => undefined)
  // A joined chat carries an actor and no pane claim.
  const joined = ctx.actor !== null && ctx.claim === null && ctx.session !== "" ? ctx.session : undefined
  if (sessionOverride !== undefined && sessionOverride === (joined ?? detected?.session)) process.stderr.write("ttt: session is automatic here; omit --session.\n")
  const session = await pickSession(sessionOverride, detected, joined)
  // A pane in another session than the joined chat's is not this caller's seat.
  const self = joined === undefined || detected?.session === joined ? detected : undefined
  const register = async(claim: RegistrationClaimV1): Promise<void> => {
    const status = await client.status()
    if (status.application.kind !== "ready") throw new CliError("daemon store is not ready", 4)
    await client.execute({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: status.application.incarnation,
      configRevision: ctx.snapshot?.configRevision ?? status.configRevision, caller: { mode: "explicit" },
      op: "register", input: { actor: { sessionId: randomUUID(), teammateId: randomUUID() } },
      registration: { actor: claim, targets: [] } })
  }
  const bindSession = async(name: string, claim: RegistrationClaimV1): Promise<string> => {
    const status = await client.status()
    if (status.application.kind !== "ready") throw new CliError("daemon store is not ready", 4)
    const reply = await client.execute({
      v: 1,
      inputVersion: 1,
      resultVersion: 1,
      requestId: randomUUID(),
      incarnation: status.application.incarnation,
      configRevision: ctx.snapshot?.configRevision ?? status.configRevision,
      caller: { mode: "explicit" },
      op: "session-create",
      input: { actor: { sessionId: randomUUID(), teammateId: randomUUID() }, name },
      registration: { actor: claim, targets: [] },
    })
    const result = reply.result
    if (result.op === "session-create") return result.data.session.name
    return name
  }
  return { settings: ctx.settings, records, register, bindSession, tmux, session, self, binPath: ctx.binPath, version: TTT_VERSION }
}

/**
 * The claim for one verified seat, with the server's live pane IDs listed after the evidence: a bound pane
 * missing from them was closed, so the board releases its binding and its name (it never reuses a pane ID).
 */
export async function seatClaim(tmux: Tmux, paneId: string, session: string, teammate: string): Promise<RegistrationClaimV1> {
  const evidence = await tmux.identity.evidence(paneId)
  // ponytail: a pane created after this listing and bound by another caller before this claim commits is released
  // too; its next call rebinds it under the same name. A writer-side tmux read would close that window.
  const live = [...new Set((await tmux.inventory.listAllPanes()).map((pane) => pane.pane))]
  return { session, teammate, live, evidence: { version: 1, server: evidence.server,
    session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane } }
}

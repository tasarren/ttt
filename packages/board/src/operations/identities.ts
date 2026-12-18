import { randomUUID } from "node:crypto"
import { and, eq, ne, sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

import type { BoardDatabase, BoardTransaction } from "../database.ts"
import { RuntimeBindingKind, layouts, runtimeBindings, sessionRecords, sessions, teammates, tmuxSessionBindings } from "../schema.ts"
import { OperationCode, OperationError, canonicalJson, fail, stamp } from "./boundary.ts"
import type { ActorRef, ChatKind, SessionViewV1, RegistrationClaimV1, RegistrationV1, RequestV1, ResolvedRefsV1, TmuxEvidenceV1, TmuxServerEvidenceV1 } from "./boundary.ts"

// A claim is resolved or created inside the caller's writer transaction, so a refusal leaves no identity.

type ResolvedRegistration = { actor: ActorRef; created: boolean }

/** One verified session object on one server generation; labels are not part of it. */
function sessionDescriptor(evidence: TmuxEvidenceV1): string {
  return canonicalJson({ version: 1, server: evidence.server, session: evidence.session })
}

/** One exact verified seat, scoped by the server generation and the session object. */
function paneDescriptor(evidence: TmuxEvidenceV1): string {
  return canonicalJson({ version: 1, kind: RuntimeBindingKind.Tmux, server: evidence.server, session: evidence.session, pane: evidence.pane })
}

/** The concrete identities a stored request names; every lookup caller can validate a retained result. */
export function refsOf(request: RequestV1): ResolvedRefsV1 {
  return { actor: request.input.actor, targets: "targets" in request.input ? request.input.targets : [] }
}

function activePaneBinding(tx: BoardTransaction, descriptor: string): typeof runtimeBindings.$inferSelect | undefined {
  return tx.select().from(runtimeBindings).where(and(
    eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
    eq(runtimeBindings.descriptor, descriptor),
    eq(runtimeBindings.active, true),
  )).get()
}

function activeSessionBinding(tx: BoardTransaction, sessionId: string): typeof tmuxSessionBindings.$inferSelect | undefined {
  return tx.select().from(tmuxSessionBindings).where(and(
    eq(tmuxSessionBindings.sessionId, sessionId),
    eq(tmuxSessionBindings.active, true),
  )).get()
}

function sessionByDescriptor(tx: BoardTransaction, evidence: TmuxEvidenceV1): typeof sessions.$inferSelect | undefined {
  const binding = tx.select().from(tmuxSessionBindings).where(and(
    eq(tmuxSessionBindings.descriptor, sessionDescriptor(evidence)),
    eq(tmuxSessionBindings.sessionObjectId, evidence.session.id),
    eq(tmuxSessionBindings.sessionCreated, evidence.session.created),
    eq(tmuxSessionBindings.active, true),
  )).get()
  return binding === undefined ? undefined : tx.select().from(sessions).where(eq(sessions.id, binding.sessionId)).get()
}

function teammateById(tx: BoardTransaction, id: string): typeof teammates.$inferSelect | undefined {
  return tx.select().from(teammates).where(eq(teammates.id, id)).get()
}

function sessionBindingMatches(binding: typeof tmuxSessionBindings.$inferSelect | undefined, evidence: TmuxEvidenceV1): boolean {
  return binding !== undefined
    && binding.descriptor === sessionDescriptor(evidence)
    && binding.sessionObjectId === evidence.session.id
    && binding.sessionCreated === evidence.session.created
}

/**
 * Read-only claim resolution: the exact active pane binding wins over any label. Null means the claim
 * has no current identity, so a retained result must not replay under it.
 */
function findRegistration(tx: BoardTransaction, claim: RegistrationClaimV1): ActorRef | null {
  const binding = activePaneBinding(tx, paneDescriptor(claim.evidence))
  if (binding === undefined) return null
  const teammate = teammateById(tx, binding.teammateId)
  if (teammate === undefined || !sessionBindingMatches(activeSessionBinding(tx, teammate.sessionId), claim.evidence)) return null
  return { sessionId: teammate.sessionId, teammateId: teammate.id }
}

/** Updates a durable session label through its verified session descriptor, or fails on a durable collision. */
function renameSession(tx: BoardTransaction, session: typeof sessions.$inferSelect, name: string): boolean {
  const nameKey = name.toLowerCase()
  if (session.nameKey !== nameKey) {
    const occupied = tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.nameKey, nameKey)).get()
    if (occupied !== undefined && occupied.id !== session.id) fail(OperationCode.SessionConflict)
    tx.update(sessions).set({ name, nameKey }).where(eq(sessions.id, session.id)).run()
    return true
  }
  if (session.name === name) return false
  tx.update(sessions).set({ name }).where(eq(sessions.id, session.id)).run()
  return true
}

/** Current and previous name keys in one session; a previous name stays reserved (DEC-133). */
function takenNames(tx: BoardTransaction, sessionId: string, except: string | null = null): Set<string> {
  return new Set(tx.select({ id: teammates.id, nameKey: teammates.nameKey, previousNameKey: teammates.previousNameKey }).from(teammates)
    .where(eq(teammates.sessionId, sessionId)).all()
    .filter((row) => row.id !== except).flatMap((row) => row.previousNameKey === null ? [row.nameKey] : [row.nameKey, row.previousNameKey]))
}

/**
 * Renames one teammate in the caller's transaction; the single writer makes the session-wide check
 * race-free. Only `name`, `name_key` and `previous_name` change, so mail and bindings stay with the ID.
 * Taking back your own previous name swaps the two; the oldest name is then free again.
 */
export function renameTeammate(tx: BoardTransaction, actor: ActorRef, name: string): boolean {
  const teammate = teammateById(tx, actor.teammateId)
  if (teammate === undefined || teammate.sessionId !== actor.sessionId) fail(OperationCode.UnknownActor)
  if (teammate.name === name) return false
  const nameKey = name.toLowerCase()
  if (takenNames(tx, teammate.sessionId, teammate.id).has(nameKey)) fail(OperationCode.IdentityConflict, `${name} is a current or previous name of another teammate`)
  const previous = nameKey === teammate.nameKey ? { previousName: teammate.previousName, previousNameKey: teammate.previousNameKey }
    : { previousName: teammate.name, previousNameKey: teammate.nameKey }
  tx.update(teammates).set({ name, nameKey, ...previous }).where(eq(teammates.id, teammate.id)).run()
  return true
}

function allocateName(tx: BoardTransaction, sessionId: string, requested: string): { name: string; created: boolean } {
  const taken = takenNames(tx, sessionId)
  if (!taken.has(requested.toLowerCase())) return { name: requested, created: false }
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${requested}-${String(suffix)}`
    if (!taken.has(candidate.toLowerCase())) return { name: candidate, created: true }
  }
}

/** Parses the server generation a stored binding was observed under; malformed evidence is uncertainty. */
function descriptorServer(descriptor: string): TmuxServerEvidenceV1 | undefined {
  try {
    const value = JSON.parse(descriptor) as { server?: unknown }
    if (typeof value.server !== "object" || value.server === null) return undefined
    const server = value.server as Record<string, unknown>
    const { socketPath, bootId, pid, startTime } = server
    if (typeof socketPath !== "string" || typeof bootId !== "string" || typeof pid !== "number" || typeof startTime !== "string") return undefined
    return { socketPath, bootId, pid, startTime }
  } catch {
    return undefined
  }
}

function connectSession(tx: BoardTransaction, claim: RegistrationClaimV1, now: string): { session: typeof sessions.$inferSelect; created: boolean } {
  const byDescriptor = sessionByDescriptor(tx, claim.evidence)
  if (byDescriptor !== undefined) return { session: byDescriptor, created: false }
  const byName = tx.select().from(sessions).where(eq(sessions.nameKey, claim.session.toLowerCase())).get()
  if (byName !== undefined) {
    const binding = activeSessionBinding(tx, byName.id)
    if (binding !== undefined) {
      const stored = descriptorServer(binding.descriptor)
      if (stored === undefined) fail(OperationCode.IdentityUncertain)
      // A different boot ID is verified absence: the reboot ended every process of the old boot.
      // On the same boot, a client that verified /proc/<old pid>/stat passes the stored generation
      // back as an absence proof; anything else stays uncertain instead of stealing the session.
      const sameBoot = stored.bootId === claim.evidence.server.bootId
      if (sameBoot && (claim.absence === undefined || canonicalJson(claim.absence) !== canonicalJson(stored))) {
        fail(OperationCode.IdentityUncertain, "the previous tmux server generation is unverified", stored)
      }
      tx.update(tmuxSessionBindings).set({ active: false }).where(eq(tmuxSessionBindings.id, binding.id)).run()
      // A new server generation ends the session's panes, never its joined chats.
      tx.update(runtimeBindings).set({ active: false }).where(and(eq(runtimeBindings.active, true), eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
        sql`${runtimeBindings.teammateId} in (select id from teammates where session_id = ${byName.id})`)).run()
    }
    tx.insert(tmuxSessionBindings).values({
      id: randomUUID(), sessionId: byName.id, descriptor: sessionDescriptor(claim.evidence),
      sessionObjectId: claim.evidence.session.id, sessionCreated: claim.evidence.session.created,
      active: true, createdAt: now,
    }).run()
    return { session: byName, created: true }
  }
  const session = { id: randomUUID(), name: claim.session, nameKey: claim.session.toLowerCase(), createdAt: now }
  tx.insert(sessions).values(session).run()
  tx.insert(tmuxSessionBindings).values({
    id: randomUUID(), sessionId: session.id, descriptor: sessionDescriptor(claim.evidence),
    sessionObjectId: claim.evidence.session.id, sessionCreated: claim.evidence.session.created,
    active: true, createdAt: now,
  }).run()
  return { session, created: true }
}

/**
 * Deactivates the session's pane bindings on the claim's exact server generation and session object whose
 * pane is not in `live`, the client's pane listing of that server. tmux never reuses a pane ID within one
 * server generation, so a missing ID is a closed pane. Mail stays with the teammate.
 */
function releaseClosedPanes(tx: BoardTransaction, sessionId: string, evidence: TmuxEvidenceV1, live: readonly string[]): void {
  if (!live.includes(evidence.pane.id)) fail(OperationCode.InvalidRequest, "the live pane list must include the claimed pane")
  const rows = tx.select({ id: runtimeBindings.id, descriptor: runtimeBindings.descriptor }).from(runtimeBindings).where(and(
    eq(runtimeBindings.active, true), eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
    sql`${runtimeBindings.teammateId} in (select id from teammates where session_id = ${sessionId})`)).all()
  for (const row of rows) {
    let pane: TmuxEvidenceV1["pane"] | undefined
    try { ({ pane } = JSON.parse(row.descriptor) as { pane?: TmuxEvidenceV1["pane"] }) } catch { continue } // malformed: never guess
    // Only an exact descriptor on this generation and session object counts; anything else is not ours to judge.
    if (pane === undefined || live.includes(pane.id) || row.descriptor !== paneDescriptor({ ...evidence, pane: { id: pane.id, windowId: pane.windowId } })) continue
    tx.update(runtimeBindings).set({ active: false }).where(eq(runtimeBindings.id, row.id)).run()
  }
}

/**
 * Resolves the caller's verified seat or creates its teammate in the same transaction. A live or
 * uncertain conflicting binding is never stolen, and a pane move never transfers a mailbox.
 */
function resolveRegistration(tx: BoardTransaction, claim: RegistrationClaimV1, now: string, create: boolean): ResolvedRegistration | null {
  if (!create) {
    const actor = findRegistration(tx, claim)
    return actor === null ? null : { actor, created: false }
  }
  const bound = activePaneBinding(tx, paneDescriptor(claim.evidence))
  if (bound !== undefined) {
    const teammate = teammateById(tx, bound.teammateId)
    if (teammate === undefined) fail(OperationCode.IdentityUncertain)
    const session = tx.select().from(sessions).where(eq(sessions.id, teammate.sessionId)).get()
    if (session === undefined || !sessionBindingMatches(activeSessionBinding(tx, session.id), claim.evidence)) fail(OperationCode.IdentityUncertain)
    const renamed = renameSession(tx, session, claim.session)
    return { actor: { sessionId: session.id, teammateId: teammate.id }, created: renamed }
  }
  const { session } = connectSession(tx, claim, now)
  renameSession(tx, session, claim.session)
  if (claim.live !== undefined) releaseClosedPanes(tx, session.id, claim.evidence, claim.live)
  const sameSession = tx.select().from(teammates).where(and(eq(teammates.sessionId, session.id), eq(teammates.nameKey, claim.teammate.toLowerCase()))).get()
  let teammate: typeof teammates.$inferSelect
  // Reconnect a teammate with no active pane (a joined chat may stay: one pane plus one chat); a name held by
  // another pane belongs to that seat, so this pane allocates its own DEC-58 suffix instead of taking that mailbox.
  if (sameSession !== undefined && tx.select({ id: runtimeBindings.id }).from(runtimeBindings).where(and(
    eq(runtimeBindings.teammateId, sameSession.id),
    eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
    eq(runtimeBindings.active, true),
  )).get() === undefined) {
    teammate = sameSession
  } else {
    const allocated = allocateName(tx, session.id, claim.teammate)
    teammate = { id: randomUUID(), sessionId: session.id, name: allocated.name, nameKey: allocated.name.toLowerCase(), origin: "tmux", createdAt: now,
      previousName: null, previousNameKey: null, handoffPath: null, leftAt: null }
    tx.insert(teammates).values(teammate).run()
  }
  tx.update(teammates).set({ leftAt: null }).where(and(eq(teammates.id, teammate.id), sql`${teammates.leftAt} is not null`)).run()
  tx.insert(runtimeBindings).values({
    id: randomUUID(), teammateId: teammate.id, kind: RuntimeBindingKind.Tmux,
    descriptor: paneDescriptor(claim.evidence), active: true, createdAt: now,
  }).run()
  return { actor: { sessionId: session.id, teammateId: teammate.id }, created: true }
}

/**
 * Replaces one claimed request's placeholder identities with their durable references. In replay mode
 * (`create=false`) a missing active binding returns null so a retained result cannot replay under a
 * replaced or moved seat. The transaction then keeps a rejection write-free.
 */
export function applyRegistration(tx: BoardTransaction, request: RequestV1, registration: RegistrationV1, now: string, create: boolean): { request: RequestV1; resolved: ResolvedRefsV1; created: boolean } | null {
  const actor = resolveRegistration(tx, registration.actor, now, create)
  if (actor === null) return null
  if (!("targets" in request.input)) {
    const concrete = { ...request, input: { ...request.input, actor: actor.actor } } as RequestV1
    return { request: concrete, resolved: { actor: actor.actor, targets: [] }, created: actor.created }
  }
  const refs: ActorRef[] = []
  let created = actor.created
  for (const [position, ref] of request.input.targets.entries()) {
    const claimed = registration.targets.find((target) => target.position === position)
    if (claimed === undefined) { refs.push(ref); continue }
    const resolved = resolveRegistration(tx, claimed.claim, now, create)
    if (resolved === null) return null
    refs.push(resolved.actor)
    created = created || resolved.created
  }
  if (refs.length === 0 || new Set(refs.map((ref) => ref.teammateId)).size !== refs.length
    || refs.some((ref) => ref.teammateId === actor.actor.teammateId)) fail(OperationCode.InvalidRequest, "empty or self audience")
  const concrete = { ...request, input: { ...request.input, actor: actor.actor, targets: refs } } as RequestV1
  return { request: concrete, resolved: { actor: actor.actor, targets: refs }, created }
}

/** The active chat binding (any non-tmux kind) that matches `where`, if any. */
function activeChat(tx: BoardTransaction, where: SQL): typeof runtimeBindings.$inferSelect | undefined {
  return tx.select().from(runtimeBindings).where(and(eq(runtimeBindings.active, true), ne(runtimeBindings.kind, RuntimeBindingKind.Tmux), where)).get()
}

/**
 * Binds one chat to `session:teammate`, creating either when missing (DEC-146). The same chat repeating its
 * join returns its binding unchanged. Another chat holding the teammate, or this chat joined as someone
 * else, is a conflict unless `replace`, which deactivates the binding in the way (mail stays). Pane bindings
 * move only through `joinPane`: a teammate holds one pane and one chat. A previous name is reserved.
 */
export function joinNative(tx: BoardTransaction, input: { session: string; teammate: string; harness: ChatKind; chat: string; replace: boolean; route: string | null; bootId: string | null }, now: string): { actor: ActorRef; bindingId: string; changed: boolean; routed: boolean } {
  let session = tx.select().from(sessions).where(eq(sessions.nameKey, input.session.toLowerCase())).get()
  if (session === undefined) {
    session = { id: randomUUID(), name: input.session, nameKey: input.session.toLowerCase(), createdAt: now }
    tx.insert(sessions).values(session).run()
  }
  let teammate = tx.select().from(teammates).where(and(eq(teammates.sessionId, session.id), eq(teammates.nameKey, input.teammate.toLowerCase()))).get()
  if (teammate === undefined) {
    if (takenNames(tx, session.id).has(input.teammate.toLowerCase())) fail(OperationCode.IdentityConflict, `${input.teammate} is reserved as a previous name`)
    teammate = { id: randomUUID(), sessionId: session.id, name: input.teammate, nameKey: input.teammate.toLowerCase(), origin: "native", createdAt: now,
      previousName: null, previousNameKey: null, handoffPath: null, leftAt: null }
    tx.insert(teammates).values(teammate).run()
  }
  const actor = { sessionId: session.id, teammateId: teammate.id }
  const mine = activeChat(tx, and(eq(runtimeBindings.kind, input.harness), eq(runtimeBindings.descriptor, input.chat))!)
  if (mine?.teammateId === teammate.id) {
    // A repeat join refreshes the wake route (pre-v0.2.4 chats have none) without counting as a new join.
    const routed = mine.route !== input.route
    if (routed) tx.update(runtimeBindings).set({ route: input.route }).where(eq(runtimeBindings.id, mine.id)).run()
    return { actor, bindingId: mine.id, changed: false, routed }
  }
  const held = activeChat(tx, eq(runtimeBindings.teammateId, teammate.id))
  // R4c: a holder joined in another boot is gone. A pre-8 holder (no boot ID) is never taken.
  const gone = held !== undefined && held.bootId !== null && input.bootId !== null && held.bootId !== input.bootId
  if (!input.replace && mine !== undefined) fail(OperationCode.IdentityConflict, "this chat already joined as another teammate; rerun with --replace to move it")
  if (!input.replace && !gone && held !== undefined) fail(OperationCode.IdentityConflict, `${session.name}:${teammate.name} is joined by another ${held.kind} chat; if that chat is gone, rerun with --replace`)
  for (const old of [mine, held]) if (old !== undefined) tx.update(runtimeBindings).set({ active: false }).where(eq(runtimeBindings.id, old.id)).run()
  const bindingId = randomUUID()
  tx.insert(runtimeBindings).values({ id: bindingId, teammateId: teammate.id, kind: input.harness, descriptor: input.chat, active: true, createdAt: now, route: input.route, bootId: input.bootId }).run()
  if (teammate.leftAt !== null) tx.update(teammates).set({ leftAt: null }).where(eq(teammates.id, teammate.id)).run()
  return { actor, bindingId, changed: true, routed: true }
}

/** The handoff path a `leave` stored, cleared by the join that takes the teammate. */
export function takeHandoff(tx: BoardTransaction, actor: ActorRef): string | null {
  const path = teammateById(tx, actor.teammateId)?.handoffPath ?? null
  if (path !== null) tx.update(teammates).set({ handoffPath: null }).where(eq(teammates.id, actor.teammateId)).run()
  return path
}

/**
 * `ttt leave`: the teammate's chat and pane bindings end, `handoff` is stored and the teammate is `left` (`left_at`),
 * so no chat rejoins it by itself; teammate, mail and name stay. With `chat` (a chat-end hook) only that chat's
 * binding ends: the teammate is `offline`, no handoff changes. Returns the released panes.
 */
export function leaveTeammate(tx: BoardTransaction, actor: ActorRef, handoff: string | null, chat: string | null, now: string): { panes: string[]; changed: boolean } {
  const released = tx.update(runtimeBindings).set({ active: false }).where(and(eq(runtimeBindings.active, true), eq(runtimeBindings.teammateId, actor.teammateId),
    chat === null ? undefined : and(ne(runtimeBindings.kind, RuntimeBindingKind.Tmux), eq(runtimeBindings.descriptor, chat))))
    .returning({ kind: runtimeBindings.kind, descriptor: runtimeBindings.descriptor }).all()
  const before = teammateById(tx, actor.teammateId)
  const stored = chat === null && (before?.handoffPath !== handoff || before.leftAt === null)
  if (stored) tx.update(teammates).set({ handoffPath: handoff, leftAt: now }).where(eq(teammates.id, actor.teammateId)).run()
  return { panes: released.filter((row) => row.kind === RuntimeBindingKind.Tmux).map((row) => row.descriptor), changed: released.length > 0 || stored }
}

/**
 * `join --replace` from inside a pane: the verified pane moves to the joined teammate. The pane's previous
 * teammate and the teammate's previous pane lose their pane binding; mail stays with each ID.
 */
export function joinPane(tx: BoardTransaction, claim: RegistrationClaimV1, actor: ActorRef, now: string): boolean {
  const { session } = connectSession(tx, claim, now)
  if (session.id !== actor.sessionId) fail(OperationCode.InvalidRequest, "the pane belongs to another session")
  if (claim.live !== undefined) releaseClosedPanes(tx, session.id, claim.evidence, claim.live)
  const descriptor = paneDescriptor(claim.evidence)
  if (activePaneBinding(tx, descriptor)?.teammateId === actor.teammateId) return false
  tx.update(runtimeBindings).set({ active: false }).where(and(eq(runtimeBindings.active, true), eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
    sql`(${runtimeBindings.descriptor} = ${descriptor} or ${runtimeBindings.teammateId} = ${actor.teammateId})`)).run()
  tx.insert(runtimeBindings).values({ id: randomUUID(), teammateId: actor.teammateId, kind: RuntimeBindingKind.Tmux, descriptor, active: true, createdAt: now }).run()
  tx.update(teammates).set({ leftAt: null }).where(and(eq(teammates.id, actor.teammateId), sql`${teammates.leftAt} is not null`)).run()
  return true
}

/**
 * `session create`: the board session NAME, created when missing. A claim (a pane of the new tmux session)
 * also binds that tmux session (A4: a board-only session gets attached). Never creates a teammate.
 */
export function createSession(tx: BoardTransaction, name: string, claim: RegistrationClaimV1 | null, now: string): { session: SessionViewV1; changed: boolean } {
  let session = tx.select().from(sessions).where(eq(sessions.nameKey, name.toLowerCase())).get()
  let changed = false
  if (session === undefined) {
    session = { id: randomUUID(), name, nameKey: name.toLowerCase(), createdAt: now }
    tx.insert(sessions).values(session).run()
    changed = true
  }
  if (claim !== null) {
    if (claim.session.toLowerCase() !== session.nameKey) fail(OperationCode.InvalidRequest, "the claim names another session")
    const bound = connectSession(tx, claim, now)
    if (bound.session.id !== session.id) fail(OperationCode.SessionConflict, `that tmux session is bound to ${bound.session.name}`)
    changed ||= bound.created
  }
  return { session: { id: session.id, name: session.name }, changed }
}

/**
 * A1: a join from a pane of the joined session also binds that tmux session, never the pane. An unverified
 * previous server generation leaves the binding as it is.
 * ponytail: no absence-proof retry here; the next pane claim or `session create --tmux` settles it.
 */
export function bindJoinedSession(tx: BoardTransaction, claim: RegistrationClaimV1, actor: ActorRef, now: string): boolean {
  try {
    const bound = connectSession(tx, claim, now)
    return bound.session.id === actor.sessionId && bound.created
  } catch(error) {
    if (error instanceof OperationError && error.code === OperationCode.IdentityUncertain) return false
    throw error
  }
}

/**
 * `session rename [OLD] NEW`: the board session, its session record and the layouts saved from it, in one
 * transaction. Returns the bound tmux session so the client can rename it after the commit.
 */
export function renameBoardSession(tx: BoardTransaction, from: string, to: string): { session: SessionViewV1; previous: string; tmux: { socketPath: string; sessionId: string } | null; changed: boolean } {
  const session = tx.select().from(sessions).where(eq(sessions.nameKey, from.toLowerCase())).get()
  if (session === undefined) fail(OperationCode.UnknownTarget, `no session ${from}`)
  const changed = renameSession(tx, session, to)
  if (changed && tx.select({ session: sessionRecords.session }).from(sessionRecords).where(eq(sessionRecords.session, to)).get() !== undefined) {
    fail(OperationCode.SessionConflict, `a session record for ${to} already exists`)
  }
  if (changed) {
    tx.update(sessionRecords).set({ session: to }).where(eq(sessionRecords.session, session.name)).run()
    tx.update(layouts).set({ sourceSession: to }).where(eq(layouts.sourceSession, session.name)).run()
  }
  const binding = activeSessionBinding(tx, session.id)
  const server = binding === undefined ? undefined : descriptorServer(binding.descriptor)
  const tmux = binding === undefined || server === undefined ? null : { socketPath: server.socketPath, sessionId: binding.sessionObjectId }
  return { session: { id: session.id, name: to }, previous: session.name, tmux, changed }
}

/** Standalone registration for callers that do not yet run a mailbox operation (tests and daemon setup). */
export class IdentityOperations {
  private readonly db: BoardDatabase

  constructor(db: BoardDatabase) {
    this.db = db
  }

  register(claim: RegistrationClaimV1, now: string = new Date().toISOString()): ActorRef {
    const time = stamp(now)
    return this.db.write((tx) => {
      const resolved = resolveRegistration(tx, claim, time, true)
      if (resolved === null) throw new Error("registration unexpectedly unresolved")
      return { value: resolved.actor, changed: resolved.created }
    })
  }

  resolve(claim: RegistrationClaimV1): ActorRef | null {
    return this.db.read((tx) => findRegistration(tx, claim))
  }
}

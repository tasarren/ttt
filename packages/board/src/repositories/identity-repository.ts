import { randomUUID } from "node:crypto"
import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm"
import type { SQL } from "drizzle-orm"

import { OperationCode, OperationError, RuntimeBindingKind, canonicalJson } from "@ttt/core"
import type {
  ActorRef,
  ChatKind,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  ResolvedRefsV1,
  SessionViewV1,
  TmuxEvidenceV1,
  TmuxServerEvidenceV1,
} from "@ttt/core"
import { fail, layouts, runtimeBindings, sessionRecords, sessions, teammates, tmuxSessionBindings } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

// A claim is resolved or created inside the caller's writer transaction, so a refusal leaves no identity.

type SessionRow = typeof sessions.$inferSelect
type TeammateRow = typeof teammates.$inferSelect
type BindingRow = typeof runtimeBindings.$inferSelect
type SessionBindingRow = typeof tmuxSessionBindings.$inferSelect
type ResolvedRegistration = { actor: ActorRef; created: boolean }
export type AppliedRegistration = { request: RequestV1; resolved: ResolvedRefsV1; created: boolean }
export type NativeJoinInput = {
  session: string
  teammate: string
  harness: ChatKind
  chat: string
  replace: boolean
  route: string | null
  bootId: string | null
}
export type NativeJoin = { actor: ActorRef; bindingId: string; changed: boolean; routed: boolean }
export type SessionRename = { session: SessionViewV1; previous: string; tmux: { socketPath: string; sessionId: string } | null; changed: boolean }

/** One verified session object on one server generation; labels are not part of it. */
function sessionDescriptor(evidence: TmuxEvidenceV1): string {
  return canonicalJson({ version: 1, server: evidence.server, session: evidence.session })
}

/** One exact verified seat, scoped by the server generation and the session object. */
function paneDescriptor(evidence: TmuxEvidenceV1): string {
  return canonicalJson({ version: 1, kind: RuntimeBindingKind.Tmux, server: evidence.server, session: evidence.session, pane: evidence.pane })
}

/** Parses the server generation a stored binding was observed under; malformed evidence is uncertainty. */
function descriptorServer(descriptor: string): TmuxServerEvidenceV1 | undefined {
  try {
    const value = JSON.parse(descriptor) as { server?: unknown }
    if (typeof value.server !== "object" || value.server === null) return undefined
    const { socketPath, bootId, pid, startTime } = value.server as Record<string, unknown>
    if (typeof socketPath !== "string" || typeof bootId !== "string" || typeof pid !== "number" || typeof startTime !== "string") return undefined
    return { socketPath, bootId, pid, startTime }
  } catch {
    return undefined
  }
}

function sessionBindingMatches(binding: SessionBindingRow | undefined, evidence: TmuxEvidenceV1): boolean {
  return binding !== undefined
    && binding.descriptor === sessionDescriptor(evidence)
    && binding.sessionObjectId === evidence.session.id
    && binding.sessionCreated === evidence.session.created
}

/** Sessions, teammates and seat bindings: claim resolution, joins, leaves and renames in one transaction. */
export class IdentityRepository {
  private readonly tx: BoardTransaction

  constructor(tx: BoardTransaction) {
    this.tx = tx
  }

  /** The concrete identities a stored request names; every lookup caller can validate a retained result. */
  static refsOf(request: RequestV1): ResolvedRefsV1 {
    return { actor: request.input.actor, targets: "targets" in request.input ? request.input.targets : [] }
  }

  /**
   * Read-only claim resolution: the exact active pane binding wins over any label. Null means the claim
   * has no current identity, so a retained result must not replay under it.
   */
  find(claim: RegistrationClaimV1): ActorRef | null {
    const binding = this.activePaneBinding(paneDescriptor(claim.evidence))
    if (binding === undefined) return null
    const teammate = this.teammateById(binding.teammateId)
    if (teammate === undefined || !sessionBindingMatches(this.activeSessionBinding(teammate.sessionId), claim.evidence)) return null
    return { sessionId: teammate.sessionId, teammateId: teammate.id }
  }

  /**
   * Resolves the caller's verified seat or creates its teammate in the same transaction. A live or
   * uncertain conflicting binding is never stolen, and a pane move never transfers a mailbox.
   */
  resolve(claim: RegistrationClaimV1, now: string, create: boolean): ResolvedRegistration | null {
    const tx = this.tx
    if (!create) {
      const actor = this.find(claim)
      return actor === null ? null : { actor, created: false }
    }
    const bound = this.activePaneBinding(paneDescriptor(claim.evidence))
    if (bound !== undefined) {
      const teammate = this.teammateById(bound.teammateId)
      if (teammate === undefined) fail(OperationCode.IdentityUncertain)
      const session = tx.select().from(sessions).where(eq(sessions.id, teammate.sessionId)).get()
      if (session === undefined || !sessionBindingMatches(this.activeSessionBinding(session.id), claim.evidence)) fail(OperationCode.IdentityUncertain)
      const renamed = this.renameSessionRow(session, claim.session)
      return { actor: { sessionId: session.id, teammateId: teammate.id }, created: renamed }
    }
    const { session } = this.connectSession(claim, now)
    this.renameSessionRow(session, claim.session)
    if (claim.live !== undefined) this.releaseClosedPanes(session.id, claim.evidence, claim.live)
    const sameName = and(eq(teammates.sessionId, session.id), eq(teammates.nameKey, claim.teammate.toLowerCase()))
    const sameSession = tx.select().from(teammates).where(sameName).get()
    // Reconnect a teammate with no active pane (a joined chat may stay: one pane plus one chat); a name held by
    // another pane belongs to that seat, so this pane allocates its own DEC-58 suffix instead of taking that mailbox.
    let teammate: TeammateRow
    if (sameSession !== undefined && !this.hasActivePane(sameSession.id)) {
      teammate = sameSession
    } else {
      const allocated = this.allocateName(session.id, claim.teammate)
      teammate = {
        id: randomUUID(), sessionId: session.id, name: allocated, nameKey: allocated.toLowerCase(), origin: "tmux", createdAt: now,
        previousName: null, previousNameKey: null, handoffPath: null, leftAt: null,
      }
      tx.insert(teammates).values(teammate).run()
    }
    tx.update(teammates).set({ leftAt: null }).where(and(eq(teammates.id, teammate.id), isNotNull(teammates.leftAt))).run()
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
  applyRegistration(request: RequestV1, registration: RegistrationV1, now: string, create: boolean): AppliedRegistration | null {
    const actor = this.resolve(registration.actor, now, create)
    if (actor === null) return null
    if (!("targets" in request.input)) {
      const concrete = { ...request, input: { ...request.input, actor: actor.actor } } as RequestV1
      return { request: concrete, resolved: { actor: actor.actor, targets: [] }, created: actor.created }
    }
    const refs: ActorRef[] = []
    let created = actor.created
    for (const [position, ref] of request.input.targets.entries()) {
      const claimed = registration.targets.find((target) => target.position === position)
      if (claimed === undefined) {
        refs.push(ref)
        continue
      }
      const resolved = this.resolve(claimed.claim, now, create)
      if (resolved === null) return null
      refs.push(resolved.actor)
      created = created || resolved.created
    }
    const duplicate = new Set(refs.map((ref) => ref.teammateId)).size !== refs.length
    const selfTarget = refs.some((ref) => ref.teammateId === actor.actor.teammateId)
    if (refs.length === 0 || duplicate || selfTarget) fail(OperationCode.InvalidRequest, "empty or self audience")
    const concrete = { ...request, input: { ...request.input, actor: actor.actor, targets: refs } } as RequestV1
    return { request: concrete, resolved: { actor: actor.actor, targets: refs }, created }
  }

  /**
   * Renames one teammate; the single writer makes the session-wide check race-free. Only `name`, `name_key` and
   * `previous_name` change, so mail and bindings stay with the ID. Taking back your own previous name swaps the
   * two; the oldest name is then free again.
   */
  renameTeammate(actor: ActorRef, name: string): boolean {
    const teammate = this.teammateById(actor.teammateId)
    if (teammate === undefined || teammate.sessionId !== actor.sessionId) fail(OperationCode.UnknownActor)
    if (teammate.name === name) return false
    const nameKey = name.toLowerCase()
    if (this.takenNames(teammate.sessionId, teammate.id).has(nameKey)) {
      fail(OperationCode.IdentityConflict, `${name} is a current or previous name of another teammate`)
    }
    const previous = nameKey === teammate.nameKey
      ? { previousName: teammate.previousName, previousNameKey: teammate.previousNameKey }
      : { previousName: teammate.name, previousNameKey: teammate.nameKey }
    this.tx.update(teammates).set({ name, nameKey, ...previous }).where(eq(teammates.id, teammate.id)).run()
    return true
  }

  /**
   * Binds one chat to `session:teammate`, creating either when missing (DEC-146). The same chat repeating its
   * join returns its binding unchanged. Another chat holding the teammate, or this chat joined as someone
   * else, is a conflict unless `replace`, which deactivates the binding in the way (mail stays). Pane bindings
   * move only through `joinPane`: a teammate holds one pane and one chat. A previous name is reserved.
   */
  joinNative(input: NativeJoinInput, now: string): NativeJoin {
    const tx = this.tx
    let session = tx.select().from(sessions).where(eq(sessions.nameKey, input.session.toLowerCase())).get()
    if (session === undefined) {
      session = { id: randomUUID(), name: input.session, nameKey: input.session.toLowerCase(), createdAt: now }
      tx.insert(sessions).values(session).run()
    }
    const teammateKey = input.teammate.toLowerCase()
    let teammate = tx.select().from(teammates).where(and(eq(teammates.sessionId, session.id), eq(teammates.nameKey, teammateKey))).get()
    if (teammate === undefined) {
      if (this.takenNames(session.id).has(teammateKey)) fail(OperationCode.IdentityConflict, `${input.teammate} is reserved as a previous name`)
      teammate = {
        id: randomUUID(), sessionId: session.id, name: input.teammate, nameKey: teammateKey, origin: "native", createdAt: now,
        previousName: null, previousNameKey: null, handoffPath: null, leftAt: null,
      }
      tx.insert(teammates).values(teammate).run()
    }
    const actor = { sessionId: session.id, teammateId: teammate.id }
    const mine = this.activeChat(and(eq(runtimeBindings.kind, input.harness), eq(runtimeBindings.descriptor, input.chat))!)
    if (mine?.teammateId === teammate.id) {
      // A repeat join refreshes the wake route (pre-v0.2.4 chats have none) without counting as a new join.
      const routed = mine.route !== input.route
      if (routed) tx.update(runtimeBindings).set({ route: input.route }).where(eq(runtimeBindings.id, mine.id)).run()
      return { actor, bindingId: mine.id, changed: false, routed }
    }
    const held = this.activeChat(eq(runtimeBindings.teammateId, teammate.id))
    // R4c: a holder joined in another boot is gone. A pre-8 holder (no boot ID) is never taken.
    const gone = held !== undefined && held.bootId !== null && input.bootId !== null && held.bootId !== input.bootId
    if (!input.replace && mine !== undefined) {
      fail(OperationCode.IdentityConflict, "this chat already joined as another teammate; rerun with --replace to move it")
    }
    if (!input.replace && !gone && held !== undefined) {
      const holder = `${session.name}:${teammate.name} is joined by another ${held.kind} chat`
      fail(OperationCode.IdentityConflict, `${holder}; if that chat is gone, rerun with --replace`)
    }
    for (const old of [mine, held]) {
      if (old !== undefined) tx.update(runtimeBindings).set({ active: false }).where(eq(runtimeBindings.id, old.id)).run()
    }
    const bindingId = randomUUID()
    tx.insert(runtimeBindings).values({
      id: bindingId, teammateId: teammate.id, kind: input.harness, descriptor: input.chat, active: true, createdAt: now,
      route: input.route, bootId: input.bootId,
    }).run()
    if (teammate.leftAt !== null) tx.update(teammates).set({ leftAt: null }).where(eq(teammates.id, teammate.id)).run()
    return { actor, bindingId, changed: true, routed: true }
  }

  /** The handoff path a `leave` stored, cleared by the join that takes the teammate. */
  takeHandoff(actor: ActorRef): string | null {
    const path = this.teammateById(actor.teammateId)?.handoffPath ?? null
    if (path !== null) this.tx.update(teammates).set({ handoffPath: null }).where(eq(teammates.id, actor.teammateId)).run()
    return path
  }

  /**
   * `ttt leave`: the teammate's chat and pane bindings end, `handoff` is stored and the teammate is `left` (`left_at`),
   * so no chat rejoins it by itself; teammate, mail and name stay. With `chat` (a chat-end hook) only that chat's
   * binding ends: the teammate is `offline`, no handoff changes. Returns the released panes.
   */
  leave(actor: ActorRef, handoff: string | null, chat: string | null, now: string): { panes: string[]; changed: boolean } {
    const tx = this.tx
    const onlyChat = chat === null ? undefined : and(ne(runtimeBindings.kind, RuntimeBindingKind.Tmux), eq(runtimeBindings.descriptor, chat))
    const released = tx.update(runtimeBindings)
      .set({ active: false })
      .where(and(eq(runtimeBindings.active, true), eq(runtimeBindings.teammateId, actor.teammateId), onlyChat))
      .returning({ kind: runtimeBindings.kind, descriptor: runtimeBindings.descriptor })
      .all()
    const before = this.teammateById(actor.teammateId)
    const stored = chat === null && (before?.handoffPath !== handoff || before.leftAt === null)
    if (stored) tx.update(teammates).set({ handoffPath: handoff, leftAt: now }).where(eq(teammates.id, actor.teammateId)).run()
    const panes = released.filter((row) => row.kind === RuntimeBindingKind.Tmux).map((row) => row.descriptor)
    return { panes, changed: released.length > 0 || stored }
  }

  /**
   * `join --replace` from inside a pane: the verified pane moves to the joined teammate. The pane's previous
   * teammate and the teammate's previous pane lose their pane binding; mail stays with each ID.
   */
  joinPane(claim: RegistrationClaimV1, actor: ActorRef, now: string): boolean {
    const tx = this.tx
    const { session } = this.connectSession(claim, now)
    if (session.id !== actor.sessionId) fail(OperationCode.InvalidRequest, "the pane belongs to another session")
    if (claim.live !== undefined) this.releaseClosedPanes(session.id, claim.evidence, claim.live)
    const descriptor = paneDescriptor(claim.evidence)
    if (this.activePaneBinding(descriptor)?.teammateId === actor.teammateId) return false
    tx.update(runtimeBindings)
      .set({ active: false })
      .where(and(
        eq(runtimeBindings.active, true),
        eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
        or(eq(runtimeBindings.descriptor, descriptor), eq(runtimeBindings.teammateId, actor.teammateId)),
      ))
      .run()
    tx.insert(runtimeBindings).values({
      id: randomUUID(), teammateId: actor.teammateId, kind: RuntimeBindingKind.Tmux, descriptor, active: true, createdAt: now,
    }).run()
    tx.update(teammates).set({ leftAt: null }).where(and(eq(teammates.id, actor.teammateId), isNotNull(teammates.leftAt))).run()
    return true
  }

  /**
   * `session create`: the board session NAME, created when missing. A claim (a pane of the new tmux session)
   * also binds that tmux session (A4: a board-only session gets attached). Never creates a teammate.
   */
  createSession(name: string, claim: RegistrationClaimV1 | null, now: string): { session: SessionViewV1; changed: boolean } {
    let session = this.tx.select().from(sessions).where(eq(sessions.nameKey, name.toLowerCase())).get()
    let changed = false
    if (session === undefined) {
      session = { id: randomUUID(), name, nameKey: name.toLowerCase(), createdAt: now }
      this.tx.insert(sessions).values(session).run()
      changed = true
    }
    if (claim !== null) {
      if (claim.session.toLowerCase() !== session.nameKey) fail(OperationCode.InvalidRequest, "the claim names another session")
      const bound = this.connectSession(claim, now)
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
  bindJoinedSession(claim: RegistrationClaimV1, actor: ActorRef, now: string): boolean {
    try {
      const bound = this.connectSession(claim, now)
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
  renameSession(from: string, to: string): SessionRename {
    const tx = this.tx
    const session = tx.select().from(sessions).where(eq(sessions.nameKey, from.toLowerCase())).get()
    if (session === undefined) fail(OperationCode.UnknownTarget, `no session ${from}`)
    const changed = this.renameSessionRow(session, to)
    if (changed) {
      const recordTaken = tx.select({ session: sessionRecords.session }).from(sessionRecords).where(eq(sessionRecords.session, to)).get() !== undefined
      if (recordTaken) fail(OperationCode.SessionConflict, `a session record for ${to} already exists`)
      tx.update(sessionRecords).set({ session: to }).where(eq(sessionRecords.session, session.name)).run()
      tx.update(layouts).set({ sourceSession: to }).where(eq(layouts.sourceSession, session.name)).run()
    }
    const binding = this.activeSessionBinding(session.id)
    const server = binding === undefined ? undefined : descriptorServer(binding.descriptor)
    const tmux = binding === undefined || server === undefined ? null : { socketPath: server.socketPath, sessionId: binding.sessionObjectId }
    return { session: { id: session.id, name: to }, previous: session.name, tmux, changed }
  }

  private activePaneBinding(descriptor: string): BindingRow | undefined {
    return this.tx.select().from(runtimeBindings).where(and(
      eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
      eq(runtimeBindings.descriptor, descriptor),
      eq(runtimeBindings.active, true),
    )).get()
  }

  private hasActivePane(teammateId: string): boolean {
    return this.tx.select({ id: runtimeBindings.id }).from(runtimeBindings).where(and(
      eq(runtimeBindings.teammateId, teammateId),
      eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
      eq(runtimeBindings.active, true),
    )).get() !== undefined
  }

  private activeSessionBinding(sessionId: string): SessionBindingRow | undefined {
    return this.tx.select().from(tmuxSessionBindings).where(and(
      eq(tmuxSessionBindings.sessionId, sessionId),
      eq(tmuxSessionBindings.active, true),
    )).get()
  }

  private sessionByDescriptor(evidence: TmuxEvidenceV1): SessionRow | undefined {
    const binding = this.tx.select().from(tmuxSessionBindings).where(and(
      eq(tmuxSessionBindings.descriptor, sessionDescriptor(evidence)),
      eq(tmuxSessionBindings.sessionObjectId, evidence.session.id),
      eq(tmuxSessionBindings.sessionCreated, evidence.session.created),
      eq(tmuxSessionBindings.active, true),
    )).get()
    return binding === undefined ? undefined : this.tx.select().from(sessions).where(eq(sessions.id, binding.sessionId)).get()
  }

  private teammateById(id: string): TeammateRow | undefined {
    return this.tx.select().from(teammates).where(eq(teammates.id, id)).get()
  }

  /** The active chat binding (any non-tmux kind) that matches `where`, if any. */
  private activeChat(where: SQL): BindingRow | undefined {
    return this.tx.select().from(runtimeBindings)
      .where(and(eq(runtimeBindings.active, true), ne(runtimeBindings.kind, RuntimeBindingKind.Tmux), where)).get()
  }

  /** Updates a durable session label through its verified session descriptor, or fails on a durable collision. */
  private renameSessionRow(session: SessionRow, name: string): boolean {
    const nameKey = name.toLowerCase()
    if (session.nameKey !== nameKey) {
      const occupied = this.tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.nameKey, nameKey)).get()
      if (occupied !== undefined && occupied.id !== session.id) fail(OperationCode.SessionConflict)
      this.tx.update(sessions).set({ name, nameKey }).where(eq(sessions.id, session.id)).run()
      return true
    }
    if (session.name === name) return false
    this.tx.update(sessions).set({ name }).where(eq(sessions.id, session.id)).run()
    return true
  }

  /** Current and previous name keys in one session; a previous name stays reserved (DEC-133). */
  private takenNames(sessionId: string, except: string | null = null): Set<string> {
    const rows = this.tx.select({ id: teammates.id, nameKey: teammates.nameKey, previousNameKey: teammates.previousNameKey })
      .from(teammates).where(eq(teammates.sessionId, sessionId)).all()
    const keys = rows
      .filter((row) => row.id !== except)
      .flatMap((row) => row.previousNameKey === null ? [row.nameKey] : [row.nameKey, row.previousNameKey])
    return new Set(keys)
  }

  /** REQUESTED when free, else REQUESTED-1, REQUESTED-2, ... (DEC-58). */
  private allocateName(sessionId: string, requested: string): string {
    const taken = this.takenNames(sessionId)
    if (!taken.has(requested.toLowerCase())) return requested
    for (let suffix = 1; ; suffix += 1) {
      const candidate = `${requested}-${String(suffix)}`
      if (!taken.has(candidate.toLowerCase())) return candidate
    }
  }

  private connectSession(claim: RegistrationClaimV1, now: string): { session: SessionRow; created: boolean } {
    const tx = this.tx
    const byDescriptor = this.sessionByDescriptor(claim.evidence)
    if (byDescriptor !== undefined) return { session: byDescriptor, created: false }
    const byName = tx.select().from(sessions).where(eq(sessions.nameKey, claim.session.toLowerCase())).get()
    if (byName !== undefined) {
      const binding = this.activeSessionBinding(byName.id)
      if (binding !== undefined) this.retireServerGeneration(byName.id, binding, claim)
      this.insertSessionBinding(byName.id, claim.evidence, now)
      return { session: byName, created: true }
    }
    const session = { id: randomUUID(), name: claim.session, nameKey: claim.session.toLowerCase(), createdAt: now }
    tx.insert(sessions).values(session).run()
    this.insertSessionBinding(session.id, claim.evidence, now)
    return { session, created: true }
  }

  /**
   * A different boot ID is verified absence: the reboot ended every process of the old boot. On the same boot,
   * a client that verified /proc/<old pid>/stat passes the stored generation back as an absence proof; anything
   * else stays uncertain instead of stealing the session. A new server generation ends the session's panes,
   * never its joined chats.
   */
  private retireServerGeneration(sessionId: string, binding: SessionBindingRow, claim: RegistrationClaimV1): void {
    const stored = descriptorServer(binding.descriptor)
    if (stored === undefined) fail(OperationCode.IdentityUncertain)
    const sameBoot = stored.bootId === claim.evidence.server.bootId
    if (sameBoot && (claim.absence === undefined || canonicalJson(claim.absence) !== canonicalJson(stored))) {
      fail(OperationCode.IdentityUncertain, "the previous tmux server generation is unverified", stored)
    }
    this.tx.update(tmuxSessionBindings).set({ active: false }).where(eq(tmuxSessionBindings.id, binding.id)).run()
    const sessionTeammates = this.tx.select({ id: teammates.id }).from(teammates).where(eq(teammates.sessionId, sessionId))
    this.tx.update(runtimeBindings)
      .set({ active: false })
      .where(and(
        eq(runtimeBindings.active, true),
        eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
        inArray(runtimeBindings.teammateId, sessionTeammates),
      ))
      .run()
  }

  private insertSessionBinding(sessionId: string, evidence: TmuxEvidenceV1, now: string): void {
    this.tx.insert(tmuxSessionBindings).values({
      id: randomUUID(), sessionId, descriptor: sessionDescriptor(evidence),
      sessionObjectId: evidence.session.id, sessionCreated: evidence.session.created,
      active: true, createdAt: now,
    }).run()
  }

  /**
   * Deactivates the session's pane bindings on the claim's exact server generation and session object whose
   * pane is not in `live`, the client's pane listing of that server. tmux never reuses a pane ID within one
   * server generation, so a missing ID is a closed pane. Mail stays with the teammate.
   */
  private releaseClosedPanes(sessionId: string, evidence: TmuxEvidenceV1, live: readonly string[]): void {
    if (!live.includes(evidence.pane.id)) fail(OperationCode.InvalidRequest, "the live pane list must include the claimed pane")
    const rows = this.tx
      .select({ id: runtimeBindings.id, descriptor: runtimeBindings.descriptor })
      .from(runtimeBindings)
      .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
      .where(and(
        eq(runtimeBindings.active, true),
        eq(runtimeBindings.kind, RuntimeBindingKind.Tmux),
        eq(teammates.sessionId, sessionId),
      ))
      .all()
    for (const row of rows) {
      let pane: TmuxEvidenceV1["pane"] | undefined
      try {
        ({ pane } = JSON.parse(row.descriptor) as { pane?: TmuxEvidenceV1["pane"] })
      } catch {
        continue // malformed: never guess
      }
      // Only an exact descriptor on this generation and session object counts; anything else is not ours to judge.
      if (pane === undefined || live.includes(pane.id)) continue
      if (row.descriptor !== paneDescriptor({ ...evidence, pane: { id: pane.id, windowId: pane.windowId } })) continue
      this.tx.update(runtimeBindings).set({ active: false }).where(eq(runtimeBindings.id, row.id)).run()
    }
  }
}

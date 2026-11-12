import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { canonicalJson } from "@ttt/board"
import type { ActorRef, DirectoryDataV1, QueryV1, RegistrationClaimV1, RegistrationV1, RequestV1 } from "@ttt/board"
import { Tmux, UserOption, resolveAgent } from "@ttt/tmux"
import type { AgentSeat, DetectionSource, LivePane, TmuxWindow } from "@ttt/tmux"

import { CliError, usageError } from "./cli-error.ts"
import { generateSeatName } from "./commands/tmux/names.ts"
import { DaemonConnection } from "./client/connection.ts"
import type { ApiOutcome, BodySink } from "./client/connection.ts"
import { RecoveryStore, recordRef } from "./client/recovery.ts"
import type { SavedRequest } from "./client/recovery.ts"
import { startDaemon } from "./daemon/start.ts"
import { daemonSettings, resolveSettings } from "./settings.ts"
import type { Settings } from "./settings.ts"

export interface Api {
  connection: DaemonConnection
  store: RecoveryStore
  incarnation: string
  configRevision: string
}

/** One invocation's resolved caller. A tmux caller carries the verified seat; `--as` never does. */
export interface Context {
  settings: Settings
  tmux: Tmux
  binPath: string
  session: string
  senderName: string
  windowName: string
  senderPane: string
  via: DetectionSource | "explicit" | "native"
  /** Verified seat claim; null for `--as` and a joined harness chat. */
  claim: RegistrationClaimV1 | null
  /** Concrete actor for `--as`, or the registered one after a committed claim. */
  actor: ActorRef | null
  api: Api | null
  directory: DirectoryDataV1 | null
  claimed: boolean
}

const NAMES_HINT = "names may have changed: run ttt tmux tree"

export type Handler = (argv: string[], ctx: Context) => Promise<void>

export interface GlobalOverrides {
  as?: string
}

/** A claim-carrying request uses random placeholder refs; the board replaces them from the claim. */
export const placeholder = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })

export function parseAddress(value: string): { session: string; teammate: string } {
  const parts = value.split(":")
  const [session, teammate] = parts
  if (parts.length !== 2 || session === undefined || teammate === undefined || session === "" || teammate === "") {
    throw usageError("--as needs SESSION:TEAMMATE")
  }
  return { session, teammate }
}

export async function createContext(overrides: GlobalOverrides, binPath: string): Promise<Context> {
  const settings = await resolveSettings()
  const tmux = new Tmux(settings.tmux)
  if (overrides.as !== undefined) return explicitContext(settings, tmux, binPath, parseAddress(overrides.as))
  // Caller order (DEC-141): --as, a registered tmux pane, a joined harness chat, else an unbound tmux pane.
  // A home without a store holds no join; never start the daemon just to learn that.
  const joined = async(): Promise<Context | null> => settings.chats.length === 0 || !existsSync(join(settings.home, "ttt.sqlite")) ? null
    : nativeContext(explicitContext(settings, tmux, binPath, { session: "", teammate: "" }))
  if (!settings.tmux.enabled) {
    const native = await joined()
    if (native !== null) return native
    throw new CliError("tmux is disabled by tmux.enabled: false; pass --as SESSION:TEAMMATE to act as an existing teammate", 2)
  }
  let detected: Awaited<ReturnType<Tmux["identity"]["detect"]>>
  try {
    detected = await tmux.identity.detect(settings.currentPane)
  } catch(error) {
    const native = await joined()
    if (native !== null) return native
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(`ttt must run inside tmux, or pass --as SESSION:TEAMMATE, or run ttt join SESSION:TEAMMATE in a harness chat (${reason})`, 2)
  }
  const stamped = await tmux.options.get({ scope: "pane", target: detected.paneId, key: UserOption.Agent }).catch(() => undefined)
  const seat = await seatContext(settings, tmux, binPath, detected, stamped ?? await defaultName(tmux, detected.session, detected.windowName))
  if (settings.chats.length === 0 || boundTeammate(seat.claim!, await directory(seat)) !== undefined) return seat
  return await nativeContext(seat) ?? seat
}

/** The `--as` caller: an existing teammate by address, with no binding change. */
export function explicitContext(settings: Settings, tmux: Tmux, binPath: string, address: { session: string; teammate: string }): Context {
  return { settings, tmux, binPath, session: address.session, senderName: address.teammate, windowName: address.teammate,
    senderPane: "", via: "explicit", claim: null, actor: null, api: null, directory: null, claimed: false }
}

/**
 * The teammate one of this process's harness chats joined, or null. `base` lends its daemon connection.
 * ponytail: nested harnesses export several chat IDs; the first joined one in CHAT_ENV order wins.
 */
async function nativeContext(base: Context): Promise<Context | null> {
  const found = await query<DirectoryDataV1>(base, { op: "directory", input: { session: null } })
  for (const { harness, chat } of base.settings.chats) {
    const binding = found.bindings.find((item) => item.kind === harness && item.descriptor === chat)
    const teammate = found.teammates.find((item) => item.id === binding?.teammateId)
    const session = found.sessions.find((item) => item.id === teammate?.sessionId)
    if (teammate === undefined || session === undefined) continue
    return { ...base, session: session.name, senderName: teammate.name, windowName: teammate.name, senderPane: "", via: "native",
      claim: null, actor: { sessionId: session.id, teammateId: teammate.id }, directory: null, claimed: false }
  }
  closeContext(base)
  base.api = null
  return null
}

/** The teammate an active tmux binding of exactly this verified pane names, if any. */
export function boundTeammate(claim: RegistrationClaimV1, found: DirectoryDataV1): DirectoryDataV1["teammates"][number] | undefined {
  const wanted = canonicalJson({ version: 1, kind: "tmux", server: claim.evidence.server, session: claim.evidence.session, pane: claim.evidence.pane })
  const binding = found.bindings.find((item) => item.kind === "tmux" && item.descriptor === wanted)
  return found.teammates.find((item) => item.id === binding?.teammateId)
}

/**
 * A caller seated in `seat.paneId`, claimed with that pane's own verified evidence. `ttt tmux create`
 * uses it to register the pane it just created, never the pane it runs in.
 */
export async function seatContext(settings: Settings, tmux: Tmux, binPath: string,
  seat: { session: string; windowName: string; paneId: string; via: DetectionSource }, teammate: string): Promise<Context> {
  const evidence = await tmux.identity.evidence(seat.paneId)
  return { settings, tmux, binPath, session: seat.session, senderName: teammate, windowName: seat.windowName,
    senderPane: seat.paneId, via: seat.via, claim: { session: seat.session, teammate, evidence: {
      version: 1, server: evidence.server,
      session: { id: evidence.session.id, created: evidence.session.created },
      pane: evidence.pane,
    } }, actor: null, api: null, directory: null, claimed: false }
}

/**
 * A naming default for an unstamped pane, with no routing meaning: the window name when no live
 * agent in the session holds it, else `WINDOW-N`. The board still suffixes a durable collision.
 */
async function defaultName(tmux: Tmux, session: string, windowName: string): Promise<string> {
  const taken = new Set((await tmux.inventory.listAllPanes().catch(() => [])).filter((pane) => pane.session === session)
    .flatMap((pane) => (pane.agent === undefined ? [] : [pane.agent])))
  return taken.has(windowName) ? generateSeatName(windowName, taken) : windowName
}

export async function openApi(ctx: Context): Promise<Api> {
  if (ctx.api !== null) return ctx.api
  const settings = await daemonSettings()
  const status = await startDaemon({ home: settings.home, configRevision: settings.configRevision, binPath: ctx.binPath })
  if (!("application" in status) || status.application.kind !== "ready") {
    const code = "application" in status && status.application.kind === "unavailable" ? status.application.code : "STARTING"
    if (code === "MIGRATION_REQUIRED") throw new CliError("this home has JSON history and no application store; run ttt migrate first (MIGRATION_REQUIRED)", 4)
    throw new CliError(`daemon application store is not ready: ${code}`, 4)
  }
  ctx.api = { connection: await DaemonConnection.open(status.home), store: await RecoveryStore.open(status.home),
    incarnation: status.application.incarnation, configRevision: settings.configRevision }
  return ctx.api
}

/** One directory read per invocation, or a fresh read after a commit. */
export async function directory(ctx: Context, refresh = false): Promise<DirectoryDataV1> {
  if (!refresh && ctx.directory !== null) return ctx.directory
  const result = await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: ctx.session } })
  ctx.directory = result
  return result
}

/** One session's directory for a qualified target; never cached as the caller's own directory. */
export async function directoryOf(ctx: Context, session: string): Promise<DirectoryDataV1> {
  return query<DirectoryDataV1>(ctx, { op: "directory", input: { session } })
}

export async function resolveExplicit(ctx: Context): Promise<ActorRef> {
  const found = await directory(ctx)
  const session = found.sessions.find((item) => item.key === ctx.session.toLowerCase())
  const teammate = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.key === ctx.senderName.toLowerCase())
  const renamed = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.previousName?.toLowerCase() === ctx.senderName.toLowerCase())
  if (teammate === undefined && renamed !== undefined) throw new CliError(`RENAMED: ${ctx.senderName} is now ${renamed.name} (${renamed.id})`, 1)
  if (teammate === undefined) throw new CliError(`unknown teammate: ${ctx.session}:${ctx.senderName}; ${NAMES_HINT}`, 1)
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  return ctx.actor
}

/** The caller ref when it already exists; a tmux caller with no durable binding yields null. */
export async function actorOfOptional(ctx: Context): Promise<ActorRef | null> {
  if (ctx.actor !== null) return ctx.actor
  if (ctx.claim === null) return resolveExplicit(ctx)
  const found = await directory(ctx)
  const session = found.sessions.find((item) => item.key === ctx.session.toLowerCase())
  const teammate = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.key === ctx.senderName.toLowerCase())
  if (teammate === undefined) return null
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  return ctx.actor
}

/** The caller ref for a query or a claim-free request. A tmux caller resolves only after a commit. */
export async function actorOf(ctx: Context): Promise<ActorRef> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) throw new CliError(`teammate ${ctx.session}:${ctx.senderName} is not registered yet`, 1)
  return actor
}

/** Re-read the directory after a claimed commit and adopt its resolved actor and targets. */
export async function adoptClaims(ctx: Context): Promise<void> {
  if (ctx.claim === null) return
  const teammate = boundTeammate(ctx.claim, await directory(ctx, true))
  if (teammate === undefined) return
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  ctx.senderName = teammate.name
  ctx.claimed = true
  if (ctx.senderPane !== "") {
    const live = await ctx.tmux.inventory.listAllPanes().catch(() => [])
    await ctx.tmux.panes.stamp(ctx.senderPane, live, { agent: teammate.name }).catch(() => undefined)
  }
}

export interface ResolvedTargets {
  /** Concrete refs for existing teammates; placeholders for claimed seats. */
  refs: ActorRef[]
  claims: { position: number; claim: RegistrationClaimV1 }[]
}

/**
 * Target names in the caller's session: existing durable teammates first, else (only for a verified
 * tmux caller) an exact verified seat carried as a claim. A typed name alone creates nothing.
 */
export async function resolveTargets(ctx: Context, names: string[]): Promise<ResolvedTargets> {
  const refs: ActorRef[] = []
  const claims: { position: number; claim: RegistrationClaimV1 }[] = []
  for (const name of names) {
    const { session: qualified, teammate } = splitTarget(name)
    const targetSession = qualified ?? ctx.session
    if (targetSession.toLowerCase() === ctx.session.toLowerCase() && teammate.toLowerCase() === ctx.senderName.toLowerCase()) {
      throw new CliError("refusing to send a message to yourself", 1)
    }
    const found = targetSession.toLowerCase() === ctx.session.toLowerCase() ? await directory(ctx) : await directoryOf(ctx, targetSession)
    const session = found.sessions.find((item) => item.key === targetSession.toLowerCase())
    const existing = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.key === teammate.toLowerCase())
    if (existing !== undefined) {
      refs.push({ sessionId: existing.sessionId, teammateId: existing.id })
      continue
    }
    const renamed = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.previousName?.toLowerCase() === teammate.toLowerCase())
    if (renamed !== undefined) throw new CliError(`RENAMED: ${teammate} is now ${renamed.name} (${renamed.id}); nothing was sent`, 1)
    if (qualified !== null || ctx.claim === null) throw new CliError(`unknown target: ${name}; ${NAMES_HINT}`, 1)
    const seat = await tmuxSeat(ctx, teammate)
    if (seat === undefined) throw new CliError(`unknown target: ${name}; ${NAMES_HINT}`, 1)
    const evidence = await ctx.tmux.identity.evidence(seat.paneId)
    refs.push(placeholder())
    claims.push({ position: refs.length - 1, claim: { session: ctx.session, teammate: seat.agent,
      evidence: { version: 1, server: evidence.server, session: { id: evidence.session.id, created: evidence.session.created }, pane: evidence.pane } } })
  }
  return { refs, claims }
}

/** `TEAMMATE` is the caller's session; `SESSION:TEAMMATE` addresses another durable session. */
function splitTarget(name: string): { session: string | null; teammate: string } {
  const at = name.indexOf(":")
  if (at < 0) return { session: null, teammate: name }
  const session = name.slice(0, at)
  const teammate = name.slice(at + 1)
  if (!session || !teammate || teammate.includes(":") || !/^[A-Za-z0-9_-]+$/.test(session) || !/^[A-Za-z0-9_-]+$/.test(teammate)) {
    throw new CliError(`invalid target: ${name}`, 2)
  }
  return { session, teammate }
}

async function tmuxSeat(ctx: Context, name: string): Promise<{ paneId: string; agent: string } | undefined> {
  if (!ctx.settings.tmux.enabled) return undefined
  const live = await ctx.tmux.inventory.listAllPanes()
  const seat = resolveAgent(live.filter((pane) => pane.session === ctx.session), name)
  return seat && { paneId: seat.paneId, agent: name }
}

export function registrationOf(ctx: Context, targets: ResolvedTargets | null = null): RegistrationV1 | undefined {
  const claims = targets?.claims ?? []
  if (ctx.claim === null) return undefined
  return { actor: ctx.claim, targets: claims }
}

export function requestOf(ctx: Context, api: Api, op: RequestV1["op"], input: unknown): RequestV1 {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: api.incarnation,
    configRevision: api.configRevision, caller: { mode: "explicit" }, op, input } as RequestV1
}

export interface Executed {
  outcome: ApiOutcome & { kind: "result" }
  bodies: Map<string, string>
  /** The published envelope; call `complete` after successful output. */
  saved: SavedRequest
  complete: () => Promise<void>
}

/** Dispatch one request with its claim, using the absence proof once on the first try. */
export async function execute(ctx: Context, request: RequestV1, registration?: RegistrationV1): Promise<Executed> {
  const api = await openApi(ctx)
  const bodies = new Map<string, string>()
  const sink: BodySink = (messageId, bytes) => {
    bodies.set(messageId, (bodies.get(messageId) ?? "") + new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  }
  // Publish before dispatch: a client death leaves a record that resolves by request ID.
  const saved = await api.store.publish(registration === undefined ? request : { ...request, registration })
  const complete = async(): Promise<void> => { await api.store.remove(recordRef(saved)) }
  const call = async(claimed: RequestV1 & { registration?: RegistrationV1 }): Promise<ApiOutcome> => {
    try { return await api.connection.call({ type: "execute", request: claimed }, sink) } catch(error) {
      throw new CliError(`request ${request.requestId} outcome unknown; inspect with: ttt recover show ${request.requestId} (${error instanceof Error ? error.message : String(error)})`, 3)
    }
  }
  let outcome = await call(registration === undefined ? request : { ...request, registration })
  if (outcome.kind === "error" && outcome.code === "IDENTITY_UNCERTAIN" && outcome.detail !== undefined && registration !== undefined) {
    const stale = outcome.detail
    if (await ctx.tmux.inventory.serverAbsent(stale)) {
      const proven = (claim: RegistrationClaimV1): RegistrationClaimV1 => ({ ...claim, absence: stale })
      outcome = await call({ ...request, registration: { actor: proven(registration.actor), targets: registration.targets.map((target) => ({ ...target, claim: proven(target.claim) })) } })
    }
  }
  if (outcome.kind !== "result") {
    await complete()
    throw refusal(outcome)
  }
  return { outcome, bodies, saved, complete }
}

/** Receipt-neutral query. A rejection is never an empty result. */
export async function query<T>(ctx: Context, input: Omit<QueryV1, "v" | "queryVersion" | "callId" | "incarnation">): Promise<T> {
  const api = await openApi(ctx)
  let outcome: ApiOutcome
  try {
    outcome = await api.connection.call({ type: "query", query: { ...input, v: 1, queryVersion: 1, callId: crypto.randomUUID(), incarnation: api.incarnation } as QueryV1 })
  } catch(error) {
    throw new CliError(`daemon query outcome unknown (${error instanceof Error ? error.message : String(error)})`, 3)
  }
  if (outcome.kind !== "result") throw refusal(outcome)
  return (outcome.result as { data: unknown }).data as T
}

export function refusal(outcome: ApiOutcome): CliError {
  if (outcome.kind === "error") return new CliError(outcome.code, 1)
  if (outcome.kind === "missing") return new CliError(`no retained result for ${outcome.requestId}`, 1)
  return new CliError("daemon returned an unexpected outcome", 4)
}

/** The tmux-facing subset shared by root commands and `ttt tmux` verbs. */
export interface ViewContext {
  settings: Settings
  tmux: Tmux
  session: string
  windowName: string
  senderName: string
}

/** A registered agent's seat plus the window it sits in. */
export interface Agent {
  window: TmuxWindow
  seat: AgentSeat
}

export async function requireAgent(ctx: Pick<Context, "tmux" | "session">, name: string): Promise<Agent> {
  return agentIn(ctx, await ctx.tmux.inventory.listAllPanes(), name)
}

export function agentIn(ctx: Pick<Context, "session">, live: LivePane[], name: string): Agent {
  const seat = resolveAgent(live.filter((pane) => pane.session === ctx.session), name)
  if (!seat) throw new CliError(`unknown target: ${ctx.session}:${name} (no registered agent)`)
  return { window: { id: seat.windowId, name: seat.windowName }, seat }
}

export function isSelf(ctx: Pick<Context, "senderName">, name: string): boolean {
  return name === ctx.senderName
}

export function closeContext(ctx: Context): void {
  ctx.api?.connection.close()
}

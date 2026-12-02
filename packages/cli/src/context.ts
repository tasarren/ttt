import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { NAME_RE, canonicalJson } from "@ttt/board"
import type { ActorRef, DirectoryDataV1, QueryV1, RegistrationClaimV1, RegistrationV1, RequestV1 } from "@ttt/board"
import { Tmux, UserOption, resolveAgent } from "@ttt/tmux"
import type { AgentSeat, DetectionSource, LivePane, TmuxWindow } from "@ttt/tmux"

import { CliError, errorMessage } from "./cli-error.ts"
import { generateSeatName } from "./commands/tmux/names.ts"
import { DaemonConnection } from "./client/connection.ts"
import type { ApiOutcome, BodySink } from "./client/connection.ts"
import { RecoveryStore, recordRef } from "./client/recovery.ts"
import type { SavedRequest } from "./client/recovery.ts"
import { loadClientSettings, readyDaemon, readyStatus } from "./daemon/start.ts"
import type { ClientConfig, SnapshotRef } from "./daemon/start.ts"
import { callerEnv } from "./settings.ts"
import type { Settings } from "./settings.ts"

export interface Api {
  connection: DaemonConnection
  store: RecoveryStore
  incarnation: string
  configRevision: string
}

/** One invocation's resolved caller. A tmux caller carries the verified seat; a joined chat never does. */
export interface Context {
  settings: Settings
  /** Daemon instance and config revision that supplied `settings`; `openApi` refuses if they drift mid-invocation. */
  snapshot: SnapshotRef
  tmux: Tmux
  binPath: string
  session: string
  senderName: string
  windowName: string
  senderPane: string
  via: DetectionSource | "base" | "native"
  /** Verified seat claim; null for a joined chat. */
  claim: RegistrationClaimV1 | null
  /** Concrete actor for a joined chat, or the registered one after a committed claim. */
  actor: ActorRef | null
  api: Api | null
  directory: DirectoryDataV1 | null
  claimed: boolean
}

const NAMES_HINT = "names may have changed: run ttt tmux tree"

export type Handler = (argv: string[], ctx: Context) => Promise<void>

/** A claim-carrying request uses random placeholder refs; the board replaces them from the claim. */
export const placeholder = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })

const JOIN_HINT = "run ttt join --name NAME"

/**
 * Caller order (DEC-144, DEC-146): a chat ID decides when present, with no tmux call; a bound chat is its
 * teammate and an unbound one is refused. Only a caller without a chat ID uses its registered tmux pane.
 */
export async function createContext(binPath: string): Promise<Context> {
  const env = callerEnv()
  const [first] = env.chats
  if (first !== undefined) {
    // A home without a store holds no join; never start the daemon just to learn that.
    if (!existsSync(join(env.home, "ttt.sqlite"))) throw new CliError(`this ${first.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
    const client = await loadClientSettings(env, binPath)
    const native = await nativeContext(baseContext(client, new Tmux(client.settings.tmux), binPath))
    if (native !== null) return native
    throw new CliError(`this ${first.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
  }
  const none = `ttt needs a registered tmux pane or a joined chat; ${JOIN_HINT}`
  // Without a chat ID or TMUX_PANE, fail before starting a daemon in an uninitialized home.
  if (env.currentPane === undefined) throw new CliError(`${none} (ttt cannot tell which tmux pane you are in (no TMUX_PANE); run ttt join SESSION --name NAME)`, 2)
  const client = await loadClientSettings(env, binPath)
  const { settings } = client
  const tmux = new Tmux(settings.tmux)
  if (!settings.tmux.enabled) throw new CliError(`${none} (tmux is disabled by tmux.enabled: false)`, 2)
  let detected: Awaited<ReturnType<Tmux["identity"]["detect"]>>
  try {
    detected = await tmux.identity.detect(settings.currentPane)
  } catch(error) {
    throw new CliError(`${none} (${errorMessage(error)})`, 2)
  }
  const stamped = await tmux.options.get({ scope: "pane", target: detected.paneId, key: UserOption.Agent }).catch(() => undefined)
  return seatContext(client, tmux, binPath, detected, stamped ?? await defaultName(tmux, detected.session, detected.windowName))
}

/** A caller with no identity yet, lending settings and a daemon connection to join, hook and chat lookup. */
export function baseContext(client: ClientConfig, tmux: Tmux, binPath: string): Context {
  return { settings: client.settings, snapshot: { configRevision: client.configRevision, instanceId: client.instanceId },
    tmux, binPath, session: "", senderName: "", windowName: "",
    senderPane: "", via: "base", claim: null, actor: null, api: null, directory: null, claimed: false }
}

/** Runs FN with a base context and always closes its daemon connection. */
export async function withBase<T>(client: ClientConfig, tmux: Tmux, binPath: string, run: (ctx: Context) => Promise<T>): Promise<T> {
  const ctx = baseContext(client, tmux, binPath)
  try { return await run(ctx) } finally { closeContext(ctx) }
}

/**
 * The teammate one of this process's chats joined, or null. `base` lends its daemon connection.
 * ponytail: nested harnesses export several chat IDs; the first joined one in CHAT_ENV order wins.
 */
export async function nativeContext(base: Context): Promise<Context | null> {
  const found = await directoryOf(base, null)
  for (const { harness, chat } of base.settings.chats) {
    const binding = chatSeat(found, harness, chat)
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
export async function seatContext(client: ClientConfig, tmux: Tmux, binPath: string,
  seat: { session: string; windowName: string; paneId: string; via: DetectionSource }, teammate: string): Promise<Context> {
  return { settings: client.settings, snapshot: { configRevision: client.configRevision, instanceId: client.instanceId },
    tmux, binPath, session: seat.session, senderName: teammate, windowName: seat.windowName,
    senderPane: seat.paneId, via: seat.via, claim: await seatClaim(tmux, seat.paneId, seat.session, teammate),
    actor: null, api: null, directory: null, claimed: false }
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
  const ready = await readyDaemon(ctx.binPath, ctx.snapshot)
  const connection = await DaemonConnection.open(ready.home)
  try {
    const live = await connection.status()
    if (live.home !== ready.home) throw new CliError("daemon reports a different canonical home", 4)
    const verified = readyStatus(live, ctx.snapshot)
    ctx.api = { connection, store: await RecoveryStore.open(verified.home), incarnation: verified.incarnation, configRevision: verified.configRevision }
    return ctx.api
  } catch(error) {
    connection.close()
    throw error
  }
}

/** One directory read per invocation, or a fresh read after a commit. */
export async function directory(ctx: Context, refresh = false): Promise<DirectoryDataV1> {
  if (!refresh && ctx.directory !== null) return ctx.directory
  const result = await directoryOf(ctx, ctx.session)
  ctx.directory = result
  return result
}

/** The active binding of one chat in a directory. */
export function chatSeat(found: DirectoryDataV1, kind: string, chat: string): DirectoryDataV1["bindings"][number] | undefined {
  return found.bindings.find((item) => item.kind === kind && item.descriptor === chat)
}

/** One session's directory (null: every session); never cached as the caller's own directory. */
export async function directoryOf(ctx: Context, session: string | null): Promise<DirectoryDataV1> {
  return query<DirectoryDataV1>(ctx, { op: "directory", input: { session } })
}

/** The caller ref when it already exists; a tmux caller with no durable binding yields null. */
export async function actorOfOptional(ctx: Context): Promise<ActorRef | null> {
  if (ctx.actor !== null || ctx.claim === null) return ctx.actor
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
    refs.push(placeholder())
    claims.push({ position: refs.length - 1, claim: await seatClaim(ctx.tmux, seat.paneId, ctx.session, seat.agent) })
  }
  return { refs, claims }
}

/** `TEAMMATE` is the caller's session; `SESSION:TEAMMATE` addresses another durable session. */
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

export function requestOf(api: Api, op: RequestV1["op"], input: unknown): RequestV1 {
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
      throw new CliError(`request ${request.requestId} outcome unknown; inspect with: ttt recover show ${request.requestId} (${errorMessage(error)})`, 3)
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
    throw new CliError(`daemon query outcome unknown (${errorMessage(error)})`, 3)
  }
  if (outcome.kind !== "result") throw refusal(outcome)
  return (outcome.result as { data: unknown }).data as T
}

function refusal(outcome: ApiOutcome): CliError {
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

function agentIn(ctx: Pick<Context, "session">, live: LivePane[], name: string): Agent {
  const seat = resolveAgent(live.filter((pane) => pane.session === ctx.session), name)
  if (!seat) throw new CliError(`unknown target: ${ctx.session}:${name} (no registered agent)`)
  return { window: { id: seat.windowId, name: seat.windowName }, seat }
}

export function closeContext(ctx: Context): void {
  ctx.api?.connection.close()
}

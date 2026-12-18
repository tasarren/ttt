import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import {
  CliError,
  NAME_RE,
  OperationError,
  canonicalJson,
  errorMessage,
} from "@ttt/core"
import type {
  ActorRef,
  BodySink,
  CliEventMap,
  CommandContext,
  CommandScope,
  DaemonClient,
  DirectoryDataV1,
  OperationReply,
  QueryV1,
  RecordsClient,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  Settings,
  SnapshotRef,
  TmuxServerEvidenceV1,
} from "@ttt/core"
import {
  RecoveryStore,
  TttDaemonClient,
  connectDaemon,
  createRecordsClient,
  recordRef,
} from "@ttt/daemon-client"
import type { SavedRequest } from "@ttt/daemon-client"
import {
  callerEnv,
  loadClientSettings,
  readyDaemon,
  readyStatus,
  socketPath,
} from "@ttt/daemon"
import type { ClientConfig } from "@ttt/daemon"
import { EventBus, EventSource } from "@ttt/events"
import { harnessesModule } from "@ttt/harnesses"
import {
  Tmux,
  UserOption,
  createTmuxModule,
  resolveAgent,
  seatClaim,
  tmuxEnabled,
} from "@ttt/tmux"
import type { AgentSeat, DetectionSource, TmuxWindow } from "@ttt/tmux"

export interface Api {
  connection: TttDaemonClient
  store: RecoveryStore
  incarnation: string
  configRevision: string
}

/** One invocation's resolved caller, implementing `CommandContext` with CLI bus and module subscribers. */
export interface Context extends CommandContext {
  settings: Settings
  snapshot: SnapshotRef
  tmux: Tmux
  tmuxActive: boolean
  binPath: string
  session: string
  senderName: string
  windowName: string
  senderPane: string
  via: DetectionSource | "base" | "native"
  claim: RegistrationClaimV1 | null
  actor: ActorRef | null
  api: Api | null
  client: DaemonClient | null
  records: RecordsClient | null
  directory: DirectoryDataV1 | null
  claimed: boolean
  bus: EventBus<CliEventMap>
}

const NAMES_HINT = "names may have changed: run ttt tmux tree"
const JOIN_HINT = "run ttt join --name NAME"

/** Where a command action runs: `caller` resolves the calling teammate; `base` needs no identity. */
export interface CliScopes {
  caller: CommandScope<Context>
  base: CommandScope<Context>
}

/** A claim-carrying request uses random placeholder refs; the board replaces them from the claim. */
export const placeholder = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })

async function wireCliBus(ctx: Context): Promise<void> {
  harnessesModule.registerCliSubscribers?.(ctx.bus, ctx)
  if (ctx.tmuxActive) {
    createTmuxModule({ tmux: ctx.settings.tmux }).registerCliSubscribers?.(ctx.bus, ctx)
  }
}

/**
 * Caller order (DEC-144, DEC-146): a chat ID decides when present, with no tmux call; a bound chat is its
 * teammate and an unbound one is refused. Only a caller without a chat ID uses its registered tmux pane.
 */
export async function createContext(binPath: string): Promise<Context> {
  const env = callerEnv()
  const [first] = env.chats
  if (first !== undefined) {
    if (!existsSync(join(env.home, "ttt.sqlite"))) {
      throw new CliError(`this ${first.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
    }
    const client = await loadClientSettings(env, binPath)
    const active = await tmuxEnabled(client.settings, env)
    const base = baseContext(client, new Tmux(client.settings.tmux), binPath, active)
    const native = await nativeContext(base)
    if (native !== null) {
      await wireCliBus(native)
      return native
    }
    throw new CliError(`this ${first.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
  }
  const none = `ttt needs a registered tmux pane or a joined chat; ${JOIN_HINT}`
  if (env.currentPane === undefined) {
    throw new CliError(`${none} (ttt cannot tell which tmux pane you are in (no TMUX_PANE); run ttt join SESSION --name NAME)`, 2)
  }
  const client = await loadClientSettings(env, binPath)
  const { settings } = client
  const active = await tmuxEnabled(settings, env)
  if (!active) throw new CliError(`${none} (tmux is disabled by tmux.enabled: false or missing on PATH)`, 2)
  const tmux = new Tmux(settings.tmux)
  let detected: Awaited<ReturnType<Tmux["identity"]["detect"]>>
  try {
    detected = await tmux.identity.detect(settings.currentPane)
  } catch(error) {
    throw new CliError(`${none} (${errorMessage(error)})`, 2)
  }
  const stamped = await tmux.options.get({ scope: "pane", target: detected.paneId, key: UserOption.Agent }).catch(() => undefined)
  const name = stamped ?? await defaultName(tmux, detected.session, detected.windowName)
  const ctx = await seatContext(client, tmux, binPath, detected, name, active)
  await wireCliBus(ctx)
  return ctx
}

/** A caller with no identity yet, lending settings and a daemon connection to join, hook and chat lookup. */
export function baseContext(client: ClientConfig, tmux: Tmux, binPath: string, tmuxActive = true): Context {
  const bus = new EventBus<CliEventMap>({ source: EventSource.Cli })
  return {
    settings: client.settings,
    snapshot: { configRevision: client.configRevision, instanceId: client.instanceId },
    tmux,
    tmuxActive,
    binPath,
    session: "",
    senderName: "",
    windowName: "",
    senderPane: "",
    via: "base",
    claim: null,
    actor: null,
    api: null,
    client: null,
    records: null,
    directory: null,
    claimed: false,
    bus,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
  }
}

/** Runs FN with a base context, flushes CLI events, and always closes its daemon connection. */
export async function withBase<T>(
  client: ClientConfig,
  tmux: Tmux,
  binPath: string,
  run: (ctx: Context) => Promise<T>,
): Promise<T> {
  const active = await tmuxEnabled(client.settings, client.settings)
  const ctx = baseContext(client, tmux, binPath, active)
  await wireCliBus(ctx)
  try {
    const out = await run(ctx)
    await ctx.bus.flush()
    return out
  } finally {
    await closeContext(ctx)
  }
}

export async function nativeContext(base: Context): Promise<Context | null> {
  const found = await directoryOf(base, null)
  for (const { harness, chat } of base.settings.chats) {
    const binding = chatSeat(found, harness, chat)
    const teammate = found.teammates.find((item) => item.id === binding?.teammateId)
    const session = found.sessions.find((item) => item.id === teammate?.sessionId)
    if (teammate === undefined || session === undefined) continue
    return {
      ...base,
      session: session.name,
      senderName: teammate.name,
      windowName: teammate.name,
      senderPane: "",
      via: "native",
      claim: null,
      actor: { sessionId: session.id, teammateId: teammate.id },
      directory: null,
      claimed: false,
    }
  }
  await closeContext(base)
  base.api = null
  base.client = null
  base.records = null
  return null
}

/** The teammate an active tmux binding of exactly this verified pane names, if any. */
export function boundTeammate(
  claim: RegistrationClaimV1,
  found: DirectoryDataV1,
): DirectoryDataV1["teammates"][number] | undefined {
  const wanted = canonicalJson({
    version: 1,
    kind: "tmux",
    server: claim.evidence.server,
    session: claim.evidence.session,
    pane: claim.evidence.pane,
  })
  const binding = found.bindings.find((item) => item.kind === "tmux" && item.descriptor === wanted)
  return found.teammates.find((item) => item.id === binding?.teammateId)
}

export async function seatContext(
  client: ClientConfig,
  tmux: Tmux,
  binPath: string,
  seat: { session: string; windowName: string; paneId: string; via: DetectionSource },
  teammate: string,
  tmuxActive = true,
): Promise<Context> {
  const base = baseContext(client, tmux, binPath, tmuxActive)
  return {
    ...base,
    session: seat.session,
    senderName: teammate,
    windowName: seat.windowName,
    senderPane: seat.paneId,
    via: seat.via,
    claim: await seatClaim(tmux, seat.paneId, seat.session, teammate),
  }
}

async function defaultName(tmux: Tmux, session: string, windowName: string): Promise<string> {
  const taken = new Set(
    (await tmux.inventory.listAllPanes().catch(() => []))
      .filter((pane) => pane.session === session)
      .flatMap((pane) => (pane.agent === undefined ? [] : [pane.agent])),
  )
  if (!taken.has(windowName)) return windowName
  for (let n = 2; ; n++) {
    const candidate = `${windowName}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

export async function openApi(ctx: Context): Promise<Api> {
  if (ctx.api !== null) return ctx.api
  const remoteUrl = ctx.settings.remoteUrl
  if (remoteUrl !== undefined) {
    const connection = await connectDaemon({
      kind: "ws",
      url: remoteUrl,
      ...(ctx.settings.remoteToken === undefined ? {} : { token: ctx.settings.remoteToken }),
    })
    try {
      const live = await connection.status()
      const verified = readyStatus(live, ctx.snapshot)
      const store = await RecoveryStore.open(ctx.settings.home)
      ctx.api = { connection, store, incarnation: verified.incarnation, configRevision: verified.configRevision }
      ctx.client = connection
      ctx.records = createRecordsClient(connection)
      return ctx.api
    } catch(error) {
      await connection.close()
      throw error
    }
  }
  const ready = await readyDaemon(ctx.binPath, ctx.snapshot)
  const connection = await connectDaemon({ kind: "unix", socketPath: socketPath(ready.home) })
  try {
    const live = await connection.status()
    if (live.home !== ready.home) throw new CliError("daemon reports a different canonical home", 4)
    const verified = readyStatus(live, ctx.snapshot)
    const store = await RecoveryStore.open(verified.home)
    ctx.api = { connection, store, incarnation: verified.incarnation, configRevision: verified.configRevision }
    ctx.client = connection
    ctx.records = createRecordsClient(connection)
    return ctx.api
  } catch(error) {
    await connection.close()
    throw error
  }
}

export async function directory(ctx: Context, refresh = false): Promise<DirectoryDataV1> {
  if (!refresh && ctx.directory !== null) return ctx.directory
  const result = await directoryOf(ctx, ctx.session)
  ctx.directory = result
  return result
}

export function chatSeat(found: DirectoryDataV1, kind: string, chat: string): DirectoryDataV1["bindings"][number] | undefined {
  return found.bindings.find((item) => item.kind === kind && item.descriptor === chat)
}

export async function directoryOf(ctx: Context, session: string | null): Promise<DirectoryDataV1> {
  return query<DirectoryDataV1>(ctx, { op: "directory", input: { session } })
}

export async function actorOfOptional(ctx: Context): Promise<ActorRef | null> {
  if (ctx.actor !== null || ctx.claim === null) return ctx.actor
  const found = await directory(ctx)
  const session = found.sessions.find((item) => item.key === ctx.session.toLowerCase())
  const teammate = session === undefined ? undefined : found.teammates.find((item) => item.sessionId === session.id && item.key === ctx.senderName.toLowerCase())
  if (teammate === undefined) return null
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  return ctx.actor
}

export async function actorOf(ctx: Context): Promise<ActorRef> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) throw new CliError(`teammate ${ctx.session}:${ctx.senderName} is not registered yet`, 1)
  return actor
}

/** Re-read the directory after a claimed commit, adopt the resolved actor, and emit `cli.seat.claimed`. */
export async function adoptClaims(ctx: Context): Promise<void> {
  if (ctx.claim === null) return
  const teammate = boundTeammate(ctx.claim, await directory(ctx, true))
  if (teammate === undefined) return
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  ctx.senderName = teammate.name
  ctx.claimed = true
  if (ctx.senderPane !== "") {
    ctx.bus.emit("cli.seat.claimed", { paneId: ctx.senderPane, teammate: teammate.name })
  }
}

export interface ResolvedTargets {
  refs: ActorRef[]
  claims: { position: number; claim: RegistrationClaimV1 }[]
}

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
  if (!ctx.tmuxActive) return undefined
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
  outcome: { kind: "result"; outcome: "committed" | "replay"; requestId: string; incarnation: string; result: OperationReply["result"]; nextRequestId: string | null }
  bodies: Map<string, string>
  saved: SavedRequest
  complete: () => Promise<void>
}

export async function execute(ctx: Context, request: RequestV1, registration?: RegistrationV1): Promise<Executed> {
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
      && ctx.tmuxActive
    ) {
      const stale = error.detail as TmuxServerEvidenceV1
      if (await ctx.tmux.inventory.serverAbsent(stale)) {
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

export async function query<T>(
  ctx: Context,
  input: Omit<QueryV1, "v" | "queryVersion" | "callId" | "incarnation">,
): Promise<T> {
  const api = await openApi(ctx)
  try {
    const result = await api.connection.query({
      ...input,
      v: 1,
      queryVersion: 1,
      callId: randomUUID(),
      incarnation: api.incarnation,
    } as QueryV1)
    return (result as { data: unknown }).data as T
  } catch(error) {
    if (error instanceof OperationError) throw new CliError(error.code, 1)
    throw new CliError(`daemon query outcome unknown (${errorMessage(error)})`, 3)
  }
}

export interface ViewContext {
  settings: Settings
  tmux: Tmux
  session: string
  windowName: string
  senderName: string
}

export interface Agent {
  window: TmuxWindow
  seat: AgentSeat
}

export async function requireAgent(ctx: Pick<Context, "tmux" | "session">, name: string): Promise<Agent> {
  const live = await ctx.tmux.inventory.listAllPanes()
  const seat = resolveAgent(live.filter((pane) => pane.session === ctx.session), name)
  if (!seat) throw new CliError(`unknown target: ${ctx.session}:${name} (no registered agent)`)
  return { window: { id: seat.windowId, name: seat.windowName }, seat }
}

export async function closeContext(ctx: Context): Promise<void> {
  await ctx.api?.connection.close()
}

export { seatClaim }

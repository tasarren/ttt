import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import type { CommandScope } from "@ttt/cli-kit"
import {
  CliError,
  ModuleRegistry,
  OperationError,
  canonicalJson,
  errorMessage,
} from "@ttt/core"
import type {
  ActorRef,
  CliEventMap,
  CommandContext,
  DaemonClient,
  DirectoryDataV1,
  QueryV1,
  RecordsClient,
  RegistrationClaimV1,
  Settings,
  SnapshotRef,
} from "@ttt/core"
import {
  RecoveryStore,
  TttDaemonClient,
  connectDaemon,
  createRecordsClient,
} from "@ttt/daemon-client"
import { callerEnv, loadClientSettings, readyDaemon, readyStatus, socketPath } from "@ttt/daemon"
import type { ClientConfig } from "@ttt/daemon"
import { EventBus, EventSource } from "@ttt/events"

export interface Api {
  connection: TttDaemonClient
  store: RecoveryStore
  incarnation: string
  configRevision: string
}

/**
 * One invocation's resolved caller, implementing `CommandContext` without concrete tmux or harness types.
 * All module capabilities (`bindingProviders`, `callerResolvers`, `configParsers`) flow through `registry`.
 */
export interface CliContext extends CommandContext {
  settings: Settings
  snapshot: SnapshotRef
  binPath: string
  session: string
  senderName: string
  via: string
  claim: RegistrationClaimV1 | null
  actor: ActorRef | null
  api: Api | null
  client: DaemonClient | null
  records: RecordsClient | null
  directory: DirectoryDataV1 | null
  claimed: boolean
  bus: EventBus<CliEventMap>
  registry: ModuleRegistry
}

const JOIN_HINT = "run ttt join --name NAME"

/** Where a command action runs: `caller` resolves the calling teammate; `base` needs no identity. */
export interface CliScopes {
  caller: CommandScope<CliContext>
  base: CommandScope<CliContext>
}

/** A claim-carrying request uses random placeholder refs; the board replaces them from the claim. */
export const placeholder = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })

/** Builds a base context with no caller identity yet and registers CLI subscribers from `registry`. */
export function createBaseContext(client: ClientConfig, registry: ModuleRegistry, binPath: string): CliContext {
  const bus = new EventBus<CliEventMap>({ source: EventSource.Cli })
  const ctx: CliContext = {
    settings: client.settings,
    snapshot: { configRevision: client.configRevision, instanceId: client.instanceId },
    binPath,
    session: "",
    senderName: "",
    via: "base",
    claim: null,
    actor: null,
    api: null,
    client: null,
    records: null,
    directory: null,
    claimed: false,
    bus,
    registry,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    connect: async() => { await openApi(ctx) },
  }
  registry.registerCliSubscribers(bus, ctx)
  return ctx
}

/** Runs `run` with a base context, flushes CLI events, and always closes its daemon connection. */
export async function withBase<T>(
  client: ClientConfig,
  registry: ModuleRegistry,
  binPath: string,
  run: (ctx: CliContext) => Promise<T>,
): Promise<T> {
  const ctx = createBaseContext(client, registry, binPath)
  try {
    const out = await run(ctx)
    await ctx.bus.flush()
    return out
  } finally {
    await closeContext(ctx)
  }
}

/**
 * Caller order: a chat ID decides when present (zero tmux calls); a bound chat is its teammate and an unbound one
 * is refused. Only a caller without a chat ID delegates to the remaining registered `callerResolvers` (e.g. tmux).
 */
export async function createCallerContext(registry: ModuleRegistry, binPath: string): Promise<CliContext> {
  const env = callerEnv()
  const [firstChat] = env.chats
  if (firstChat !== undefined) {
    if (!existsSync(join(env.home, "ttt.sqlite"))) {
      throw new CliError(`this ${firstChat.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
    }
    const client = await loadClientSettings(env, binPath)
    const base = createBaseContext(client, registry, binPath)
    const native = await nativeContext(base)
    if (native !== null) return native
    throw new CliError(`this ${firstChat.harness} chat has not joined a teammate; ${JOIN_HINT}`, 2)
  }

  const none = `ttt needs a registered tmux pane or a joined chat; ${JOIN_HINT}`
  if (env.currentPane === undefined) {
    throw new CliError(`${none} (no TMUX_PANE; run ttt join SESSION --name NAME)`, 2)
  }
  const client = await loadClientSettings(env, binPath)
  const base = createBaseContext(client, registry, binPath)
  for (const resolver of registry.callerResolvers()) {
    const resolved = await resolver(env, base)
    if (resolved !== null) {
      base.session = resolved.session
      base.senderName = resolved.senderName
      base.via = resolved.via
      base.claim = resolved.claim
      base.actor = resolved.actor
      return base
    }
  }
  await closeContext(base)
  throw new CliError(`${none} (tmux is disabled by tmux.enabled: false or missing on PATH)`, 2)
}

export async function nativeContext(base: CliContext): Promise<CliContext | null> {
  if (base.settings.chats.length === 0) return null
  const found = await directoryOf(base, null)
  for (const { harness, chat } of base.settings.chats) {
    const binding = chatSeat(found, harness, chat)
    const teammate = found.teammates.find((item) => item.id === binding?.teammateId)
    const session = found.sessions.find((item) => item.id === teammate?.sessionId)
    if (teammate === undefined || session === undefined) continue
    base.session = session.name
    base.senderName = teammate.name
    base.via = "native"
    base.claim = null
    base.actor = { sessionId: session.id, teammateId: teammate.id }
    base.directory = null
    base.claimed = false
    return base
  }
  await closeContext(base)
  base.api = null
  base.client = null
  base.records = null
  return null
}

/** The teammate an active tmux binding of exactly this verified claim names, if any. */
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

export async function openApi(ctx: CliContext): Promise<Api> {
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

export async function directory(ctx: CliContext, refresh = false): Promise<DirectoryDataV1> {
  if (!refresh && ctx.directory !== null) return ctx.directory
  const result = await directoryOf(ctx, ctx.session)
  ctx.directory = result
  return result
}

export function chatSeat(found: DirectoryDataV1, kind: string, chat: string): DirectoryDataV1["bindings"][number] | undefined {
  return found.bindings.find((item) => item.kind === kind && item.descriptor === chat)
}

export async function directoryOf(ctx: CliContext, session: string | null): Promise<DirectoryDataV1> {
  return query<DirectoryDataV1>(ctx, { op: "directory", input: { session } })
}

export async function actorOfOptional(ctx: CliContext): Promise<ActorRef | null> {
  if (ctx.actor !== null || ctx.claim === null) return ctx.actor
  const found = await directory(ctx)
  const session = found.sessions.find((item) => item.key === ctx.session.toLowerCase())
  const teammate = session === undefined
    ? undefined
    : found.teammates.find((item) => item.sessionId === session.id && item.key === ctx.senderName.toLowerCase())
  if (teammate === undefined) return null
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  return ctx.actor
}

export async function actorOf(ctx: CliContext): Promise<ActorRef> {
  const actor = await actorOfOptional(ctx)
  if (actor === null) throw new CliError(`teammate ${ctx.session}:${ctx.senderName} is not registered yet`, 1)
  return actor
}

/** Re-read the directory after a claimed commit and adopt the resolved actor. */
export async function adoptClaims(ctx: CliContext): Promise<void> {
  if (ctx.claim === null) return
  const teammate = boundTeammate(ctx.claim, await directory(ctx, true))
  if (teammate === undefined) return
  ctx.actor = { sessionId: teammate.sessionId, teammateId: teammate.id }
  ctx.senderName = teammate.name
  ctx.claimed = true
}

export async function query<T>(
  ctx: CliContext,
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

export async function closeContext(ctx: CliContext): Promise<void> {
  await ctx.api?.connection.close()
}

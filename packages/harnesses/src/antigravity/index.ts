import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"

import { findNodeAtLocation, getNodeValue } from "jsonc-parser"

import { NAME_RE, RuntimeBindingKind, wakePath } from "@ttt/core"
import type { BindingRef, SeatDescriptor, Settings } from "@ttt/core"

import { HOOK_TIMEOUT_SECONDS, TITLE_TIMEOUT_MS, WakeOutcome, chatTitle, routeField } from "../adapter.ts"
import type {
  HarnessAdapter,
  HarnessSetupTarget,
  SetupFileTarget,
  TitleRequest,
  WakeRequest,
} from "../adapter.ts"
import {
  insertProperty,
  invalidDocument,
  parseDocument,
  readDocument,
  removeProperty,
  writeDocument,
} from "../setup-editor.ts"

const execFileAsync = promisify(execFile)

/** Longest agentapi error text copied into a refusal. */
const ERROR_TEXT_LIMIT = 200

const ANTIGRAVITY_HOOK_COMMAND = { type: "command", command: "ttt hook antigravity", timeout: HOOK_TIMEOUT_SECONDS }
const ANTIGRAVITY_HOOK = JSON.stringify({ PreInvocation: [ANTIGRAVITY_HOOK_COMMAND], Stop: [ANTIGRAVITY_HOOK_COMMAND] })

/**
 * The Antigravity wake route of this process's agy chat: `{file, agentapi}`, or null without an agy chat.
 * The file `<TTT_HOME>/wake/antigravity-CHAT.route` (0600) holds the language server address and CSRF token
 * of the agy process this agent shell belongs to, so SQLite never stores the secret.
 */
export async function saveAntigravityRoute(settings: Settings): Promise<Record<string, string> | null> {
  const chat = settings.chats.find((item) => item.harness === RuntimeBindingKind.Antigravity)?.chat
  if (chat === undefined || !NAME_RE.test(chat)) return null
  const folder = wakePath(settings.home)
  const file = join(folder, `antigravity-${chat}.route`)
  const server = settings.antigravityServer
  if (server !== null) {
    const text = `${JSON.stringify(server)}\n`
    const stored = await readFile(file, "utf8").catch(() => "")
    if (stored !== text) {
      await mkdir(folder, { recursive: true })
      await writeFile(file, text, { mode: 0o600 })
    }
  }
  return { file, agentapi: join(settings.routeHomes.antigravityHome, "bin", "agentapi") }
}

/** The `error` field of agentapi's JSON answer, or "" when there is none. */
function agentapiError(stdout: string | undefined): string {
  try {
    const { error } = JSON.parse(stdout ?? "") as { error?: unknown }
    return typeof error === "string" ? error.slice(0, ERROR_TEXT_LIMIT) : ""
  } catch {
    return ""
  }
}

async function readServerRoute(file: string): Promise<{ address: string; token: string }> {
  const missing = `no agy server route at ${file}; run ttt join in the chat`
  const text = await readFile(file, "utf8").catch(() => { throw new Error(missing) })
  const { address, token } = JSON.parse(text) as { address?: unknown; token?: unknown }
  if (typeof address !== "string" || typeof token !== "string") throw new Error(missing)
  return { address, token }
}

async function editAntigravity(target: SetupFileTarget, remove: boolean): Promise<boolean> {
  const text = await readDocument(target.path)
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalidDocument(target, "expected a JSON object")
  const group = findNodeAtLocation(tree, ["ttt"])
  if (remove) {
    if (group === undefined) return false
    await writeDocument(target.path, removeProperty(text, tree, "ttt"))
    return true
  }
  if (group !== undefined && JSON.stringify(getNodeValue(group)) === ANTIGRAVITY_HOOK) return false
  const next = group === undefined
    ? insertProperty(text, tree, "ttt", ANTIGRAVITY_HOOK)
    : text.slice(0, group.offset) + ANTIGRAVITY_HOOK + text.slice(group.offset + group.length)
  await writeDocument(target.path, next)
  return true
}

/**
 * Antigravity (`agy`): `agentapi send-message` against the chat's language server. A normal wake goes only to an
 * idle chat (its Stop hook leaves an `.idle` marker); a busy one is skipped and its Stop hook delivers instead.
 */
export class AntigravityHarness implements HarnessAdapter {
  readonly kind = RuntimeBindingKind.Antigravity
  readonly carriesBodies = true
  private readonly presenceDir: string

  readonly setupTarget: HarnessSetupTarget = {
    userFolder: (paths) => join(paths.home, ".gemini"),
    target: (project, paths) => ({
      path: project ? join(paths.cwd, ".agents", "hooks.json") : join(paths.home, ".gemini", "config", "hooks.json"),
      jsonc: false,
    }),
    edit: (target, remove) => editAntigravity(target, remove),
  }

  constructor(presenceDir: string) {
    this.presenceDir = presenceDir
  }

  async wake({ wake, text, urgent, signal }: WakeRequest): Promise<WakeOutcome> {
    const route = JSON.parse(wake.route) as Record<string, string>
    const routeFile = routeField(route, "file", this.kind)
    const agentapi = routeField(route, "agentapi", this.kind)
    const idleMarker = join(dirname(routeFile), `antigravity-${wake.chat}.idle`)
    if (!urgent && !existsSync(idleMarker)) return WakeOutcome.Skipped
    const { address, token } = await readServerRoute(routeFile)
    let stdout: string
    try {
      const environment = { ...process.env, ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token }
      ;({ stdout } = await execFileAsync(agentapi, ["send-message", wake.chat, text], { env: environment, signal }))
    } catch(error) {
      const failure = error as { code?: unknown; name?: string; stdout?: string }
      if (failure.name === "AbortError") throw new Error("agentapi timed out", { cause: error })
      const detail = agentapiError(failure.stdout) || (failure.stdout ?? "").trim().slice(0, ERROR_TEXT_LIMIT)
      throw new Error(`agentapi failed (${String(failure.code)}): ${detail}`, { cause: error })
    }
    const refusal = agentapiError(stdout)
    if (refusal !== "") throw new Error(`agentapi failed: ${refusal}`)
    await rm(idleMarker, { force: true })
    return WakeOutcome.Accepted
  }

  async discoverRoute(settings: Settings): Promise<Record<string, string> | null> {
    return saveAntigravityRoute(settings)
  }

  async title({ settings, chat, teammate, now }: TitleRequest): Promise<string | undefined> {
    const server = settings.antigravityServer
    if (server === null) return undefined
    const oldTitle = this.readTitle(settings.routeHomes.antigravityHome, chat)
    const title = chatTitle(teammate, oldTitle, now)
    if (title === undefined) return oldTitle
    const response = await fetch(`http://${server.address}/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations`, {
      method: "POST",
      signal: AbortSignal.timeout(TITLE_TIMEOUT_MS),
      headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": server.token },
      body: JSON.stringify({ cascadeId: chat, annotations: { title }, mergeAnnotations: true }),
    })
    await response.body?.cancel()
    return response.ok ? title : oldTitle
  }

  async storedTitle(settings: Settings, chat: string): Promise<string | undefined> {
    const value = this.readTitle(settings.routeHomes.antigravityHome, chat)
    return value === "" ? undefined : value
  }

  async onJoined(settings: Settings): Promise<void> {
    await saveAntigravityRoute(settings)
  }

  async onLeft(settings: Settings, binding: BindingRef): Promise<void> {
    if (binding.kind !== this.kind || !NAME_RE.test(binding.descriptor)) return
    for (const suffix of ["route", "idle", "last"]) {
      await rm(wakePath(settings.home, `antigravity-${binding.descriptor}.${suffix}`), { force: true })
    }
  }

  /**
   * Closed-seat sweep: true when `<presenceDir>/<chat>.lock` exists and `flock -n` takes it, so no agy process
   * still holds the chat. ponytail: Linux `flock`; a missing `flock` binary returns false (never releases).
   */
  readonly isGone = async(seat: SeatDescriptor): Promise<boolean> => {
    if (seat.kind !== RuntimeBindingKind.Antigravity) return false
    const lock = join(this.presenceDir, `${seat.descriptor}.lock`)
    if (!existsSync(lock)) return false
    try {
      await execFileAsync("flock", ["-n", lock, "true"])
      return true
    } catch {
      return false
    }
  }

  /** The chat's title from agy's summary database; "" before agy has written one. */
  private readTitle(antigravityHome: string, chat: string): string {
    try {
      const database = new DatabaseSync(join(antigravityHome, "conversation_summaries.db"), { readOnly: true })
      try {
        const query = database.prepare("select title from conversation_summaries where conversation_id = ?")
        const row = query.get(chat) as { title?: unknown } | undefined
        return typeof row?.title === "string" ? row.title : ""
      } finally {
        database.close()
      }
    } catch {
      return ""
    }
  }
}

/** Kept for callers that only need the probe. */
export function createAntigravitySeatProbe(presenceDir: string): (seat: SeatDescriptor) => Promise<boolean> {
  return new AntigravityHarness(presenceDir).isGone
}

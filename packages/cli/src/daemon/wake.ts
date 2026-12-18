import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, rm, stat } from "node:fs/promises"
import { request } from "node:http"
import { dirname, join } from "node:path"
import type { Duplex } from "node:stream"
import { promisify } from "node:util"

import type { DeliveryAttempt } from "@ttt/board"
import { codexEnv } from "../settings.ts"
import { TTT_VERSION } from "../version.ts"
import { claudeWake } from "./claude-wake.ts"
import { errorMessage } from "../cli-error.ts"

const exec = promisify(execFile)
type Wake = NonNullable<DeliveryAttempt["wake"]>

/** SPEC errors and limits: each route call gets 10 s. */
export const WAKE_TIMEOUT_MS = 10_000

/** `skipped`: Antigravity busy skip; the chat's Stop hook delivers instead, so nothing is marked. */
export type WakeOutcome = "accepted" | "skipped"

/**
 * Asks the chat's route to start or steer a turn with `text` (REQ-34, REQ-35). Resolves when the route
 * accepted or busy-skipped; throws a message without password, token or body when it refused or was unavailable.
 */
export async function wakeChat(wake: Wake, text: string, urgent: boolean, token: string, signal: AbortSignal): Promise<WakeOutcome> {
  const route = JSON.parse(wake.route) as Record<string, string>
  switch (wake.kind) {
    case "opencode":
      // OpenCode holds a `queue` wake in the chat's inbox until the running turn ends. The wake carries the mail
      // itself and marks it read, so it is never withdrawn. ponytail: the `queued_wakes` table stays unused (schema).
      await opencode(route["registration"]!, `/api/session/${encodeURIComponent(wake.chat)}/synthetic`, "POST", { id: opencodeId(token), text, delivery: urgent ? "steer" : "queue" }, signal)
      return "accepted"
    case "codex": await codex(route["codexHome"]!, route["cwd"]!, wake.chat, text, urgent, signal); return "accepted"
    case "claude": await claudeWake(wake, text, signal); return "accepted"
    case "antigravity": return antigravity(route["file"]!, route["agentapi"]!, wake.chat, text, urgent, signal)
    default: throw new Error(`no wake route for ${wake.kind}`)
  }
}

/**
 * OpenCode 2.2.7 accepts only `msg_` + 12 hex time digits + 14 chars (packages/schema/src/identifier.ts); a UUID
 * answers HTTP 400. The token's hex fills the tail, so one attempt keeps one ID.
 */
function opencodeId(token: string): string {
  const time = (BigInt(Date.now()) * 0x1000n) & 0xffff_ffff_ffffn // OpenCode keeps the low 6 bytes too
  return `msg_${time.toString(16).padStart(12, "0")}${token.replaceAll("-", "").slice(0, 14)}`
}

/** One call to the OpenCode service of `registration`; the password is read from the 0600 file at each call and never stored (REQ-37). */
export async function opencodeFetch(registration: string, path: string, method: string, body: object | null, signal: AbortSignal): Promise<Response> {
  const { url, password } = JSON.parse(await readFile(registration, "utf8")) as { url?: unknown; password?: unknown }
  if (typeof url !== "string") throw new Error(`no service url in ${registration}`)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (typeof password === "string") headers["authorization"] = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  return fetch(`${url.replace(/\/$/, "")}${path}`, { method, headers, ...(body === null ? {} : { body: JSON.stringify(body) }), signal })
}

async function opencode(registration: string, path: string, method: string, body: object | null, signal: AbortSignal): Promise<void> {
  const response = await opencodeFetch(registration, path, method, body, signal)
  await response.body?.cancel()
  if (!response.ok) throw new Error(`OpenCode service answered HTTP ${response.status}`)
}

/**
 * The shared Codex app-server control socket. Without it `codex queue` starts an embedded server and reports a
 * false success, so a wake refuses. Every wake tries `codexTurnStart`; a busy thread (normal mail) or a failed call
 * queues the notice for the next turn (DEC-156).
 */
export function codexSocket(codexHome: string): string {
  return join(codexHome, "app-server-control", "app-server-control.sock")
}

async function codex(codexHome: string, cwd: string, chat: string, text: string, urgent: boolean, signal: AbortSignal): Promise<void> {
  const socket = codexSocket(codexHome)
  if (!(await stat(socket).catch(() => null))?.isSocket()) throw new Error(`no Codex app-server control socket at ${socket}`)
  try {
    if (await codexTurnStart(socket, chat, cwd, text, urgent, signal)) return
  } catch(error) {
    if (signal.aborted) throw error
    process.stderr.write(`ttt: codex turn/start failed (${errorMessage(error)}); queueing the wake\n`)
  }
  let stdout: string
  try {
    ({ stdout } = await exec("codex", ["queue", "--thread", chat, "--cd", cwd, "--message", text], { env: codexEnv(codexHome), signal }))
  } catch(error) {
    const failed = error as { code?: unknown; name?: string }
    throw new Error(failed.name === "AbortError" ? "codex queue timed out" : `codex queue failed (${String(failed.code)})`, { cause: error })
  }
  if (!stdout.includes("Queued message")) throw new Error("codex queue did not report a queued message")
}

/**
 * `agentapi send-message CHAT TEXT` with the language server address and CSRF token from the 0600 route file;
 * it starts a turn in an idle chat and steers a busy one at its next model call. Urgent mail always goes. Normal
 * mail goes only when the chat's Stop hook marked it idle: a busy chat sees the notice from its own hooks, so the
 * wake is accepted without a call. An unknown chat ID also answers OK (agy does not check it).
 */
async function antigravity(file: string, agentapi: string, chat: string, text: string, urgent: boolean, signal: AbortSignal): Promise<WakeOutcome> {
  const idle = join(dirname(file), `antigravity-${chat}.idle`)
  if (!urgent && !existsSync(idle)) return "skipped"
  const { address, token } = JSON.parse(await readFile(file, "utf8").catch(() => { throw new Error(`no agy server route at ${file}; run ttt join in the chat`) })) as { address?: unknown; token?: unknown }
  if (typeof address !== "string" || typeof token !== "string") throw new Error(`no agy server route at ${file}; run ttt join in the chat`)
  let stdout: string
  try {
    ({ stdout } = await exec(agentapi, ["send-message", chat, text], { env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token }, signal }))
  } catch(error) {
    const failed = error as { code?: unknown; name?: string; stdout?: string }
    throw new Error(failed.name === "AbortError" ? "agentapi timed out" : `agentapi failed (${String(failed.code)}): ${agentapiError(failed.stdout) || (failed.stdout ?? "").trim().slice(0, 200)}`, { cause: error })
  }
  const refused = agentapiError(stdout)
  if (refused !== "") throw new Error(`agentapi failed: ${refused}`)
  await rm(idle, { force: true })
  return "accepted"
}

/** The `error` text of an agentapi JSON answer, cut short, or ""; agentapi never echoes the token. */
function agentapiError(stdout: string | undefined): string {
  try {
    const { error } = JSON.parse(stdout ?? "") as { error?: unknown }
    return typeof error === "string" ? error.slice(0, 200) : ""
  } catch {
    return ""
  }
}

interface Rpc { id?: unknown; result?: unknown; error?: { message?: unknown } }

/**
 * Starts a turn on the shared app-server; false when a normal wake finds the thread busy, so it queues instead.
 * The thread's status decides: an unloaded thread (its TUI closed and the app-server let it go) is resumed first,
 * since `turn/start` alone answers `thread not found` and `codex queue` waits for the chat to open again; an idle one
 * gets a turn; a busy one is steered only by urgent mail.
 */
async function codexTurnStart(socket: string, chat: string, cwd: string, text: string, urgent: boolean, signal: AbortSignal): Promise<boolean> {
  return codexControl(socket, signal, async(call) => {
    const read = await call("thread/read", { threadId: chat, includeTurns: false }) as { thread?: { status?: { type?: unknown } } } | undefined
    const status = read?.thread?.status?.type
    if (status === "active" && !urgent) return false
    if (status === "notLoaded") await call("thread/resume", { threadId: chat, cwd, excludeTurns: true })
    const result = await call("turn/start", { threadId: chat, input: [{ type: "text", text }] }) as { turn?: { id?: unknown } } | undefined
    if (typeof result?.turn?.id !== "string") throw new Error("turn/start returned no turn id")
    return true
  })
}

/**
 * App-server JSON-RPC over the control socket, which speaks WebSocket (`ws://localhost/rpc`): initialize,
 * initialized, then `work` with a `call(method, params)` that resolves the result or throws the error message.
 */
export async function codexControl<T>(socket: string, signal: AbortSignal, work: (call: (method: string, params: object) => Promise<unknown>) => Promise<T>): Promise<T> {
  const ws = await new Promise<Duplex>((resolve, reject) => {
    const req = request({ socketPath: socket, path: "/rpc", signal, headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"),
    } })
    // ponytail: the accept key is not checked; the peer is the owner's private socket, not a network server.
    req.on("upgrade", (_res, stream, head) => { if (head.length > 0) stream.unshift(head); resolve(stream) })
    req.on("response", (res) => { res.resume(); reject(new Error(`control socket answered HTTP ${String(res.statusCode)}`)) })
    req.on("error", reject)
    req.end()
  })
  const messages: Rpc[] = []
  let pending: Buffer = Buffer.alloc(0), partial = "", ended = false, wake = (): void => {}
  ws.on("data", (chunk: Buffer) => {
    const { frames, rest } = wsFrames(Buffer.concat([pending, chunk]))
    pending = rest
    for (const frame of frames) {
      if (frame.opcode === 8) ws.end()
      if (frame.opcode !== 1 && frame.opcode !== 0) continue
      partial += frame.payload.toString()
      if (!frame.fin) continue
      // A malformed reply must refuse the wake, not throw inside the listener and end the daemon.
      try { messages.push(JSON.parse(partial) as Rpc) } catch { ended = true; ws.destroy(); break }
      partial = ""
    }
    wake()
  })
  ws.on("close", () => { ended = true; wake() })
  ws.on("error", () => { ended = true; wake() })
  const onAbort = (): void => { ws.destroy() }
  signal.addEventListener("abort", onAbort)
  let next = 0
  const call = async(method: string, params: object): Promise<unknown> => {
    const id = ++next
    ws.write(wsFrame(JSON.stringify({ id, method, params }), true))
    for (;;) {
      const reply = messages.find((message) => message.id === id)
      if (reply?.error) throw new Error(`${method}: ${String(reply.error.message)}`)
      if (reply) return reply.result
      if (ended) throw new Error(signal.aborted ? `${method} timed out` : "control socket closed")
      await new Promise<void>((resolve) => { wake = resolve })
    }
  }
  try {
    await call("initialize", { clientInfo: { name: "ttt", title: null, version: TTT_VERSION } })
    ws.write(wsFrame(JSON.stringify({ method: "initialized" }), true))
    return await work(call)
  } finally {
    signal.removeEventListener("abort", onAbort)
    ws.destroy()
  }
}

/** One unfragmented WebSocket text frame; clients mask, servers do not (RFC 6455 5.2). */
export function wsFrame(text: string, mask: boolean): Buffer {
  const payload = Buffer.from(text)
  const size = payload.length < 126 ? [payload.length] : payload.length < 65_536 ? [126, payload.length >> 8, payload.length & 255] : null
  const head = size ? Buffer.from([0x81, ...size]) : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(8)])
  if (!size) head.writeBigUInt64BE(BigInt(payload.length), 2)
  if (!mask) return Buffer.concat([head, payload])
  head[1]! |= 0x80
  const key = randomBytes(4)
  for (let i = 0; i < payload.length; i++) payload[i]! ^= key[i % 4]!
  return Buffer.concat([head, key, payload])
}

/** Complete frames in `buffer` (masked or not) and the bytes of an incomplete trailing frame. */
export function wsFrames(buffer: Buffer): { frames: { fin: boolean; opcode: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { fin: boolean; opcode: number; payload: Buffer }[] = []
  let at = 0
  for (;;) {
    if (buffer.length < at + 2) break
    const masked = (buffer[at + 1]! & 0x80) !== 0
    let size = buffer[at + 1]! & 0x7f, start = at + 2
    if (size === 126) { if (buffer.length < at + 4) break; size = buffer.readUInt16BE(at + 2); start = at + 4 }
    if (size === 127) { if (buffer.length < at + 10) break; size = Number(buffer.readBigUInt64BE(at + 2)); start = at + 10 }
    const key = masked ? buffer.subarray(start, start + 4) : null
    if (key) start += 4
    if (buffer.length < start + size) break
    const payload = Buffer.from(buffer.subarray(start, start + size))
    if (key) for (let i = 0; i < payload.length; i++) payload[i]! ^= key[i % 4]!
    frames.push({ fin: (buffer[at]! & 0x80) !== 0, opcode: buffer[at]! & 0x0f, payload })
    at = start + size
  }
  return { frames, rest: buffer.subarray(at) }
}

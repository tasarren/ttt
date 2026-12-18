import { readFile } from "node:fs/promises"

import { RuntimeBindingKind } from "@ttt/core"

import { TITLE_TIMEOUT_MS, WakeOutcome, chatTitle, routeField } from "./adapter.ts"
import type { HarnessAdapter, TitleRequest, WakeRequest } from "./adapter.ts"

/**
 * One call to the OpenCode service of `registration`; the password is read from the 0600 file at each call and
 * never stored (REQ-37).
 */
export async function opencodeFetch(
  registration: string,
  path: string,
  method: string,
  body: object | null,
  signal: AbortSignal,
): Promise<Response> {
  const { url, password } = JSON.parse(await readFile(registration, "utf8")) as { url?: unknown; password?: unknown }
  if (typeof url !== "string") throw new Error(`no service url in ${registration}`)
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (typeof password === "string") headers["authorization"] = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const init: RequestInit = { method, headers, signal }
  if (body !== null) init.body = JSON.stringify(body)
  return fetch(`${url.replace(/\/$/, "")}${path}`, init)
}

/** OpenCode message IDs sort by time: 48 bits of milliseconds, then the delivery token as a stable suffix. */
function opencodeMessageId(token: string): string {
  const time = (BigInt(Date.now()) * 0x1000n) & 0xffff_ffff_ffffn
  return `msg_${time.toString(16).padStart(12, "0")}${token.replaceAll("-", "").slice(0, 14)}`
}

/** OpenCode: a synthetic user message through the shared service; urgent steers the running turn. */
export class OpenCodeHarness implements HarnessAdapter {
  readonly kind = RuntimeBindingKind.OpenCode
  readonly carriesBodies = true

  async wake({ wake, text, urgent, token, signal }: WakeRequest): Promise<WakeOutcome> {
    const registration = routeField(JSON.parse(wake.route) as Record<string, string>, "registration", this.kind)
    const path = `/api/session/${encodeURIComponent(wake.chat)}/synthetic`
    const body = { id: opencodeMessageId(token), text, delivery: urgent ? "steer" : "queue" }
    const response = await opencodeFetch(registration, path, "POST", body, signal)
    await response.body?.cancel()
    if (!response.ok) throw new Error(`OpenCode service answered HTTP ${response.status}`)
    return WakeOutcome.Accepted
  }

  async title({ chat, route, teammate, now }: TitleRequest): Promise<string | undefined> {
    const registration = route?.["registration"]
    if (registration === undefined) return undefined
    const path = `/api/session/${encodeURIComponent(chat)}`
    const call = (method: string, at: string, body: object | null): Promise<Response> =>
      opencodeFetch(registration, at, method, body, AbortSignal.timeout(TITLE_TIMEOUT_MS))
    const found = await call("GET", path, null)
    if (!found.ok) {
      await found.body?.cancel()
      return undefined
    }
    const answer = await found.json() as { data?: { title?: unknown }; title?: unknown }
    const rawTitle = answer.data?.title ?? answer.title
    const oldTitle = typeof rawTitle === "string" ? rawTitle : ""
    const title = chatTitle(teammate, oldTitle, now)
    if (title === undefined) return oldTitle
    const renamed = await call("POST", `${path}/rename`, { title })
    await renamed.body?.cancel()
    // Older services have no rename route; they take a PATCH of the session.
    if (renamed.status === 404) await (await call("PATCH", path, { title })).body?.cancel()
    return title
  }
}

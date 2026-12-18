import { existsSync } from "node:fs"
import { cp, readFile, readdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { findNodeAtLocation } from "jsonc-parser"
import type { Node } from "jsonc-parser"

import { CliError, RuntimeBindingKind, errorMessage } from "@ttt/core"
import type { Settings } from "@ttt/core"

import { TITLE_TIMEOUT_MS, WakeOutcome, chatTitle, routeField } from "../adapter.ts"
import type {
  HarnessAdapter,
  HarnessSetupTarget,
  SetupFileTarget,
  TitleRequest,
  WakeRequest,
} from "../adapter.ts"
import {
  existingOrDefault,
  insertChild,
  insertProperty,
  invalidDocument,
  isEmptyNode,
  parseDocument,
  readDocument,
  removeChild,
  removeProperty,
  writeDocument,
} from "../setup-editor.ts"

const LEGACY_PLUGIN = /[\\/](?:@tasarren[\\/]ttt|packages[\\/]cli)[\\/]opencode-plugin[\\/]?$/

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

  readonly setupTarget: HarnessSetupTarget = {
    userFolder: (paths) => (
      paths.opencodeConfig === undefined
        ? join(paths.xdgConfigHome, "opencode")
        : dirname(paths.opencodeConfig)
    ),
    target: (project, paths) => {
      if (!project && paths.opencodeConfig !== undefined) return { path: paths.opencodeConfig, jsonc: true }
      const directory = project ? paths.cwd : join(paths.xdgConfigHome, "opencode")
      return { path: existingOrDefault(join(directory, "opencode.jsonc"), join(directory, "opencode.json")), jsonc: true }
    },
    edit: editOpenCode,
  }

  async wake({ wake, text, urgent, token, signal }: WakeRequest): Promise<WakeOutcome> {
    const registration = routeField(JSON.parse(wake.route) as Record<string, string>, "registration", this.kind)
    const path = `/api/session/${encodeURIComponent(wake.chat)}/synthetic`
    const body = { id: opencodeMessageId(token), text, delivery: urgent ? "steer" : "queue" }
    const response = await opencodeFetch(registration, path, "POST", body, signal)
    await response.body?.cancel()
    if (!response.ok) throw new Error(`OpenCode service answered HTTP ${response.status}`)
    return WakeOutcome.Accepted
  }

  async discoverRoute(settings: Settings, chat: string): Promise<Record<string, string> | null> {
    const folder = settings.routeHomes.opencodeState
    const names = await readdir(folder).catch(() => [])
    for (const name of names.filter((item) => /^service(-[^/]+)?\.json$/.test(item)).sort()) {
      const registration = join(folder, name)
      try {
        const found = await opencodeFetch(registration, `/api/session/${encodeURIComponent(chat)}`, "GET", null, AbortSignal.timeout(2000))
        await found.body?.cancel()
        if (found.ok) return { registration }
      } catch {
        // ponytail: an unreadable registration or a dead service is skipped; join never fails on discovery.
      }
    }
    return null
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

async function editOpenCode(target: SetupFileTarget, remove: boolean, home: string): Promise<boolean> {
  const plugin = join(home, "opencode-plugin")
  const original = await readDocument(target.path)
  // Remove: drop our plugin entry. Add: drop only legacy entries, then add ours once.
  const isStale = (entry: string): boolean => (entry === plugin ? remove : LEGACY_PLUGIN.test(entry))
  let next = removePlugins(original, target, isStale, remove)
  if (!remove) {
    await cp(pluginDirectory(), plugin, { recursive: true }).catch((error: unknown) => {
      throw new CliError(`cannot copy the OpenCode plugin to ${plugin}: ${errorMessage(error)}; not changed`, 2)
    })
    next = addPlugin(next, target, plugin)
  }
  if (next === original) return false
  await writeDocument(target.path, next)
  return true
}

function pluginDirectory(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(directory, "opencode-plugin"))) return join(directory, "opencode-plugin")
    const parent = dirname(directory)
    if (parent === directory) throw new CliError("cannot locate the shipped OpenCode plugin; not changed", 2)
    directory = parent
  }
}

function addPlugin(text: string, target: SetupFileTarget, plugin: string): string {
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalidDocument(target, "expected a JSON object")
  const entry = JSON.stringify({ package: plugin })
  const list = findNodeAtLocation(tree, ["plugins"])
  if (list === undefined) return insertProperty(text, tree, "plugins", JSON.stringify([{ package: plugin }]))
  if (list.type !== "array") throw invalidDocument(target, "plugins must be an array")
  if ((list.children ?? []).some((item) => pluginEntry(item) === plugin)) return text
  return insertChild(text, list, entry)
}

function removePlugins(
  text: string,
  target: SetupFileTarget,
  matches: (entry: string) => boolean,
  dropEmpty: boolean,
): string {
  let current = text
  for (;;) {
    const tree = parseDocument(current, target)
    const list = findNodeAtLocation(tree, ["plugins"])
    if (list === undefined || list.type !== "array") break
    const entry = (list.children ?? []).find((item) => {
      const value = pluginEntry(item)
      return value !== undefined && matches(value)
    })
    if (entry === undefined) break
    current = removeChild(current, list, entry)
  }

  const tree = parseDocument(current, target)
  const list = findNodeAtLocation(tree, ["plugins"])
  if (dropEmpty && list !== undefined && isEmptyNode(list)) current = removeProperty(current, tree, "plugins")
  return current
}

function pluginEntry(node: Node): string | undefined {
  const value = node.type === "string" ? node.value : findNodeAtLocation(node, ["package"])?.value
  return typeof value === "string" ? value : undefined
}

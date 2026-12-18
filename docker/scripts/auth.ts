// Credential routes: which sign-in each harness uses, the secrets the lab must never print, and the TUI command
// line that carries only its route's credentials.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { COMMAND, HARNESS, HARNESS_OF, HARNESSES, KEYS, OAUTH } from "./harness.ts"
import type { Harness, Target } from "./harness.ts"
import { credentialValues, DIR, ENV, PROXY_URL, variable } from "./settings.ts"

export const ROUTE = { oauth: "oauth", key: "key", proxy: "proxy", none: "none" } as const
export type Route = (typeof ROUTE)[keyof typeof ROUTE]

/** Every credential variable; a TUI starts without all but its own route's. */
const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", ENV.proxyUrl, ENV.proxyKey] as const

/** A token inside a sign-in file: long enough that it never matches ordinary text. */
const TOKEN = /[\w.+/=-]{16,}/g
const MIN_SECRET = 8

/** The staged Compose secret for a harness's sign-in file. */
export const signInFile = (harness: Harness): string => join(DIR.secrets, OAUTH[harness].secret)

/** First match wins: a staged sign-in file, a native key, the proxy (never Antigravity: its Gemini route has no tool calls). */
export function route(harness: Harness): Route {
  if (existsSync(signInFile(harness))) return ROUTE.oauth
  if (KEYS[harness].some((name) => variable(name))) return ROUTE.key
  return PROXY_URL && harness !== HARNESS.antigravity ? ROUTE.proxy : ROUTE.none
}

/** Every secret string the lab must never print: credential variables and the tokens inside staged sign-in files. */
export function secrets(): string[] {
  const values = credentialValues()
  for (const harness of HARNESSES.filter((name) => existsSync(signInFile(name)))) {
    values.push(...readFileSync(signInFile(harness), "utf8").match(TOKEN) ?? [])
  }
  return values.filter((value) => value.length >= MIN_SECRET)
}

/**
 * The TUI command line, run by a pane shell: `env` drops every credential its route does not use, so a native key
 * never reaches the proxy and a sign-in file is never shadowed.
 */
export function tui(target: Target): string {
  const harness = HARNESS_OF[target]
  const using = route(harness)
  const claudeProxy = using === ROUTE.proxy && harness === HARNESS.claude
  const keep: readonly string[] = using === ROUTE.key ? KEYS[harness] : using === ROUTE.proxy && !claudeProxy ? [ENV.proxyKey] : []
  const unset = CREDENTIALS.filter((name) => !keep.includes(name)).map((name) => `-u ${name}`)
  // Claude reads the proxy from its own variables; the pane shell expands them, the typed line holds no value.
  const set = claudeProxy ? [`ANTHROPIC_BASE_URL="$${ENV.proxyUrl}"`, `ANTHROPIC_AUTH_TOKEN="$${ENV.proxyKey}"`] : []
  return ["env", ...unset, ...set, ...COMMAND[target]].join(" ")
}

// Lab settings: the only module that reads the environment, plus the fixed container paths and names.
import { join } from "node:path"
import { TARGETS } from "./harness.ts"
import type { Harness, Target } from "./harness.ts"

export const DIR = { out: "/app/out", pack: "/app/pack", lab: "/tmp/lab", secrets: "/run/secrets" } as const
/** The git project every harness works in; `sub` proves `ttt setup --project` finds its root. */
export const WORK = join(DIR.lab, "project")
/** Raw command logs, screens and answers: in memory only, gone at exit (they can hold refreshed tokens). */
export const LOGS = join(DIR.lab, "logs")
/** Every `ttt hook` call a harness makes, one line each (see the `ttt` shim in lab.ts). */
export const HOOK_LOG = join(DIR.lab, "hooks.log")
export const SESSION = "Lab"
/** The lab's own teammate: it sends every mail and reads every reply. */
export const SENDER = "Boss"

export const ENV = {
  harnesses: "TTT_LAB_HARNESSES",
  proxyUrl: "TTT_LAB_PROXY_URL",
  proxyKey: "TTT_LAB_PROXY_KEY",
} as const

export const PROXY_URL = process.env[ENV.proxyUrl]?.replace(/\/$/, "") ?? ""

export const variable = (name: string): string => process.env[name] ?? ""

/** TTT_LAB_MODEL_<HARNESS>; empty: the harness default. */
export const model = (harness: Harness): string => variable(`TTT_LAB_MODEL_${harness.toUpperCase()}`)

/** Values of every variable named like a credential (KEY, TOKEN, SECRET). */
export function credentialValues(): string[] {
  return Object.entries(process.env).filter(([name]) => /KEY|TOKEN|SECRET/.test(name)).map(([, value]) => value ?? "")
}

/** TTT_LAB_HARNESSES (default: every target); an unknown name or an empty list stops the lab before it starts. */
export function wanted(): Target[] {
  const names = (process.env[ENV.harnesses] ?? TARGETS.join(" ")).split(/\s+/).filter(Boolean)
  const unknown = names.filter((name) => !(TARGETS as readonly string[]).includes(name))
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(`${ENV.harnesses} must list one or more of: ${TARGETS.join(" ")}${unknown.length ? ` (unknown: ${unknown.join(" ")})` : ""}`)
  }
  return TARGETS.filter((name) => names.includes(name))
}

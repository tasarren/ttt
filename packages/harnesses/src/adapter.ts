import type { ChatKind, DeliveryWake, Settings } from "@ttt/core"

/** SPEC errors and limits: each route call gets 10 s. */
export const WAKE_TIMEOUT_MS = 10_000

/** Chat titling is best effort and must never hold up a join. */
export const TITLE_TIMEOUT_MS = 2000

export const WakeOutcome = {
  Accepted: "accepted",
  /** Antigravity busy skip: the chat's Stop hook delivers instead, so nothing is marked. */
  Skipped: "skipped",
} as const
export type WakeOutcome = (typeof WakeOutcome)[keyof typeof WakeOutcome]

/** One wake request as the registry hands it to an adapter. */
export interface WakeRequest {
  wake: DeliveryWake
  text: string
  urgent: boolean
  /** Delivery token; OpenCode derives its idempotent message ID from it. */
  token: string
  signal: AbortSignal
}

/** One chat-title request after `ttt join`. */
export interface TitleRequest {
  settings: Settings
  chat: string
  /** The stored wake route of the chat, parsed; null when the harness has none. */
  route: Record<string, string> | null
  teammate: string
  now: Date
}

/** What TTT knows about one harness chat: how to wake it and how to name it after its teammate. */
export interface HarnessAdapter {
  readonly kind: ChatKind
  /** False when the harness reads the mail itself (Claude's wake hook), so the wake carries a notice only. */
  readonly carriesBodies: boolean
  wake(request: WakeRequest): Promise<WakeOutcome>
  /** Sets the join title and returns the chat's title; undefined when unknown. May throw; the registry swallows it. */
  title(request: TitleRequest): Promise<string | undefined>
}

/**
 * The join title `NAME-DDMMYY_HHMM` (local time), or `NAME-DDMMYY_HHMM-OLD` after an old title; undefined when the
 * old title already starts with `NAME-` (rejoin, resume), so it stays.
 */
export function chatTitle(name: string, oldTitle: string, now: Date): string | undefined {
  const kept = oldTitle.trim()
  if (kept.toLowerCase().startsWith(`${name.toLowerCase()}-`)) return undefined
  const twoDigits = (value: number): string => String(value).padStart(2, "0")
  const date = `${twoDigits(now.getDate())}${twoDigits(now.getMonth() + 1)}${twoDigits(now.getFullYear() % 100)}`
  const time = `${twoDigits(now.getHours())}${twoDigits(now.getMinutes())}`
  const stamp = `${name}-${date}_${time}`
  return kept === "" ? stamp : `${stamp}-${kept}`
}

/** Reads one string field of a parsed route; a missing field is a route error, never a silent default. */
export function routeField(route: Record<string, string>, field: string, harness: string): string {
  const value = route[field]
  if (value === undefined) throw new Error(`${harness} wake route has no ${field}`)
  return value
}

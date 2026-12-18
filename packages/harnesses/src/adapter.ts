import type { BindingRef, ChatKind, DeliveryWake, Settings, SetupPaths } from "@ttt/core"

/** SPEC errors and limits: each route call gets 10 s. */
export const WAKE_TIMEOUT_MS = 10_000

/** Chat titling is best effort and must never hold up a join. */
export const TITLE_TIMEOUT_MS = 2000

/** Default timeout for installed harness hooks (seconds). */
export const HOOK_TIMEOUT_SECONDS = 20

/** Default timeout for SessionEnd hooks (seconds). */
export const END_HOOK_TIMEOUT_SECONDS = 3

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

/** One chat-title request after `ttt join` or `ttt rename`. */
export interface TitleRequest {
  settings: Settings
  chat: string
  /** The stored wake route of the chat, parsed; null when the harness has none. */
  route: Record<string, string> | null
  teammate: string
  now: Date
}

/** Where a harness stores its hook or plugin config file. */
export interface SetupFileTarget {
  path: string
  /** OpenCode reads JSONC; Claude, Codex and Antigravity hook files are strict JSON. */
  jsonc: boolean
}

/** One hook entry written into a strict JSON `hooks.json` / `settings.json` file. */
export interface HookEntry {
  event: string
  hook: { type: "command"; command: string; timeout: number; asyncRewake?: true }
}

/** Per-harness setup configuration delegated to by `HarnessSetup`. */
export interface HarnessSetupTarget {
  userFolder(paths: SetupPaths): string
  target(project: boolean, paths: SetupPaths): SetupFileTarget
  edit(target: SetupFileTarget, remove: boolean, home: string): Promise<boolean>
  afterRemove?(home: string): Promise<void>
  trustHint?: string
}

/**
 * What TTT knows about one harness chat: how to wake it, discover its route, name it after its teammate,
 * clean up its local state on join/leave, and install/remove its setup hooks.
 */
export interface HarnessAdapter {
  readonly kind: ChatKind
  /** False when the harness reads the mail itself (Claude's wake hook), so the wake carries a notice only. */
  readonly carriesBodies: boolean
  /** Hook/plugin setup metadata owned by this harness adapter. */
  readonly setupTarget: HarnessSetupTarget
  wake(request: WakeRequest): Promise<WakeOutcome>
  /** Discovers this chat's non-secret wake route metadata, or null when unavailable. */
  discoverRoute(settings: Settings, chat: string): Promise<Record<string, string> | null>
  /** Sets the join/rename title and returns the chat's title; undefined when unknown. May throw; the registry swallows it. */
  title(request: TitleRequest): Promise<string | undefined>
  /** Reads the harness's stored chat title without mutating anything, when supported. */
  storedTitle?(settings: Settings, chat: string): Promise<string | undefined>
  /** Optional cleanup / local route persistence invoked after `cli.chat.joined`. */
  onJoined?(settings: Settings, chat: string, replacedBindings: readonly BindingRef[], changed: boolean): Promise<void>
  /** Optional cleanup invoked after `cli.teammate.left`. */
  onLeft?(settings: Settings, binding: BindingRef): Promise<void>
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

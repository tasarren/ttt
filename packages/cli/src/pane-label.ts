import type { Tmux } from "@ttt/tmux"

import type { Settings } from "./settings.ts"

/** A resolved chat lifecycle event; the only input the tmux side of chat events sees. */
export interface ChatShown {
  harness: string
  /** Null when the chat has no active teammate: the pane shows `-`. */
  teammate: string | null
  title: string | undefined
  ended: boolean
}

/**
 * The tmux consumer of chat lifecycle events: labels the caller's pane `HARNESS | TEAMMATE @ TITLE`. The only tmux
 * code on the chat-event path; removing tmux removes this file and its calls. Silent and best effort.
 */
export async function labelPane(settings: Settings, tmux: Tmux, shown: ChatShown): Promise<void> {
  const pane = settings.currentPane
  if (!settings.tmux.enabled || pane === undefined || !/^%\d+$/.test(pane)) return
  const text = shown.ended || shown.teammate === null ? null : labelText(shown.harness, shown.teammate, shown.title)
  await tmux.panes.label(pane, text).catch(() => undefined)
}

/** `opencode | Senior @ fix labels`; the join stamp `Senior-DDMMYY_HHMM-` is dropped unless nothing follows it. */
export function labelText(harness: string, teammate: string, title: string | undefined): string {
  const stamp = new RegExp(`^${teammate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{6}_\\d{4}-(?=.)`, "i")
  const short = title?.trim().replace(stamp, "") ?? ""
  return short === "" ? `${harness} | ${teammate}` : `${harness} | ${teammate} @ ${short}`
}

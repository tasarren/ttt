import { CliError } from "@ttt/core"
import type { ConfigSectionParser, TmuxEnabledMode, TmuxTimingOptions } from "@ttt/core"
import { z } from "zod"

/** Node timers clamp delays above 2^31-1 ms; timing settings stay below that bound. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface TmuxConfigValues extends TmuxTimingOptions {
  enabled: TmuxEnabledMode
  badges: boolean
}

export const DEFAULT_TMUX_CONFIG: TmuxConfigValues = {
  enabled: "auto",
  inputSettleMs: 800,
  postPasteMs: 500,
  enterPresses: 3,
  postSendMs: 300,
  badges: true,
}

const TmuxEnabledSchema = z.union([z.boolean(), z.literal("auto")])

const TmuxConfigSchema = z.strictObject({
  enabled: TmuxEnabledSchema.default(DEFAULT_TMUX_CONFIG.enabled),
  inputSettleMs: z.number().int().min(0).max(MAX_TIMER_MS).default(DEFAULT_TMUX_CONFIG.inputSettleMs),
  postPasteMs: z.number().int().min(0).max(MAX_TIMER_MS).default(DEFAULT_TMUX_CONFIG.postPasteMs),
  enterPresses: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_TMUX_CONFIG.enterPresses),
  postSendMs: z.number().int().min(0).max(MAX_TIMER_MS).default(DEFAULT_TMUX_CONFIG.postSendMs),
  badges: z.boolean().default(DEFAULT_TMUX_CONFIG.badges),
})

function formatTmuxConfigError(error: z.ZodError, file: string): CliError {
  const issue = error.issues[0]
  if (issue?.code === "unrecognized_keys") {
    const unknownKey = issue.keys[0] ?? ""
    return new CliError(`${file}: unknown setting "tmux.${unknownKey}"`, 2)
  }
  const field = issue?.path[0]
  if (typeof field !== "string") {
    return new CliError(`${file}: tmux must be an object`, 2)
  }
  if (field === "enabled") {
    return new CliError(`${file}: tmux.enabled must be true, false, or "auto"`, 2)
  }
  if (field === "badges") {
    return new CliError(`${file}: tmux.badges must be a boolean`, 2)
  }
  if (field === "enterPresses") {
    return new CliError(`${file}: tmux.enterPresses must be an integer from 0 to ${Number.MAX_SAFE_INTEGER}`, 2)
  }
  return new CliError(`${file}: tmux.${field} must be an integer from 0 to ${MAX_TIMER_MS}`, 2)
}

/**
 * Zod v4 parser for the top-level `tmux` configuration section.
 * Returns strictly JSON-serializable data so `op: "config"` can serialize it without loss.
 */
export const parseTmuxConfig: ConfigSectionParser = (raw: unknown, file: string): TmuxConfigValues => {
  const input = raw === undefined ? {} : raw
  const parsed = TmuxConfigSchema.safeParse(input)
  if (!parsed.success) {
    throw formatTmuxConfigError(parsed.error, file)
  }
  const config = parsed.data
  // One delivery sleeps settle + postPaste per press + postSend; callers add a 2 s deadline margin.
  const deliveryMs = config.inputSettleMs + config.postPasteMs * Math.max(1, config.enterPresses) + config.postSendMs + 2000
  if (!Number.isSafeInteger(deliveryMs)) {
    throw new CliError(`${file}: tmux timing values overflow safe delivery timeout`, 2)
  }
  return {
    enabled: config.enabled,
    inputSettleMs: config.inputSettleMs,
    postPasteMs: config.postPasteMs,
    enterPresses: config.enterPresses,
    postSendMs: config.postSendMs,
    badges: config.badges,
  }
}

export const tmuxConfigParsers: Readonly<Record<string, ConfigSectionParser>> = {
  tmux: parseTmuxConfig,
}

import { parseCommandArgs } from "../../args.ts"
import { usageError } from "../../cli-error.ts"
import type { TmuxVerb } from "../../tmux-context.ts"
import { createSession } from "./setup.ts"

const RESTORE_OPTIONS = { name: { type: "string" }, cwd: { type: "string" } } as const

/**
 * `ttt tmux restore NAME [--name SESSION] [--cwd DIR]`: creates tmux session SESSION (default NAME) from layout NAME.
 * Restoring under the same name reconnects to the same board (boards are keyed by session name).
 */
export const restore: TmuxVerb = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, RESTORE_OPTIONS)
  const [layout, ...extra] = positionals
  if (layout === undefined || extra.length > 0) throw usageError("usage: ttt tmux restore LAYOUT [--name SESSION] [--cwd DIR]")
  await createSession(ctx, { name: values.name ?? layout, layout, ...(values.cwd !== undefined ? { cwd: values.cwd } : {}) })
}

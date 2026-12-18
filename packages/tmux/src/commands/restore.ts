import type { TmuxVerbContext } from "./tmux-context.ts"
import { createSession } from "./setup.ts"


/**
 * `ttt tmux restore NAME [--name SESSION] [--cwd DIR]`: creates tmux session SESSION (default NAME) from layout NAME.
 * Restoring under the same name reconnects to the same board (boards are keyed by session name).
 */
export async function restore(ctx: TmuxVerbContext, layout: string, options: { name?: string; cwd?: string }): Promise<void> {
  await createSession(ctx, { name: options.name ?? layout, layout, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) })
}

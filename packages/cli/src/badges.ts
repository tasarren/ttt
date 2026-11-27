import { OptionScope, UserOption } from "@ttt/tmux"

import type { Context } from "./context.ts"
import { readDirectory } from "./commands/directory.ts"

/**
 * Copies unread counters into the `@ttt_unread` window option so the status line can
 * render a badge: a window's badge sums the mailboxes of every agent stamped in it.
 * The board keeps counting as before; this only
 * mirrors. One `list-windows` and one pane read, writes only what differs, then one status redraw.
 * Best-effort: a stale badge self-heals on anyone's next command, so a failure is
 * reported once and dropped.
 */
export async function syncBadges(ctx: Context): Promise<void> {
  if (!ctx.settings.tmux.badges) return
  try {
    const [badges, live, directory] = await Promise.all([
      ctx.tmux.inventory.listBadges(ctx.session),
      ctx.tmux.inventory.listAllPanes(),
      readDirectory(ctx.binPath, ctx.session),
    ])
    const counts = new Map<string, number>()
    for (const item of directory.unread) {
      const name = directory.teammates.find((teammate) => teammate.id === item.teammateId)?.name
      if (name !== undefined) counts.set(name, item.count)
    }
    const writes: Promise<void>[] = []
    for (const window of badges) {
      let wanted = 0
      for (const pane of live) {
        if (pane.windowId === window.id && pane.agent !== undefined) wanted += counts.get(pane.agent) ?? 0
      }
      if (wanted === window.unread) continue
      const ref = { scope: OptionScope.Window, target: window.id, key: UserOption.Unread } as const
      writes.push(wanted === 0 ? ctx.tmux.options.unset(ref) : ctx.tmux.options.set(ref, String(wanted)))
    }
    if (writes.length === 0) return
    await Promise.all(writes)
    await ctx.tmux.screen.refreshStatus(ctx.session)
  } catch(error) {
    // No tmux session for this board session (chat outside tmux): nothing to badge, nothing to report.
    if (!(await ctx.tmux.inventory.hasSession(ctx.session).catch(() => false))) return
    process.stderr.write(`ttt: badge sync skipped: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

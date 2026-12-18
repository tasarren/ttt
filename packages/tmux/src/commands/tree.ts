import type { TreeSession } from "../index.ts"

import type { TmuxVerbContext } from "./tmux-context.ts"


/** `ttt tmux tree [--json]`: the live Session > Window > Pane view with the ttt stamps. */
export async function tree(ctx: TmuxVerbContext, options: { json?: boolean }): Promise<void> {
  const found = await ctx.tmux.inventory.tree(ctx.session)
  process.stdout.write(options.json === true ? `${JSON.stringify(found, null, 2)}\n` : formatTree(found))
}

function formatTree(session: TreeSession): string {
  const lines = [`${session.name} ${session.id}${session.attached ? " (attached)" : ""}`]
  for (const window of session.windows) {
    lines.push(`  ${window.index}:${window.name} ${window.id}${window.active ? " *" : ""}`)
    for (const pane of window.panes) {
      const tags = [
        ...(pane.agent !== undefined ? [`agent=${pane.agent}`] : []),
        ...(pane.paneTitle !== undefined ? [`title=${pane.paneTitle}`] : []),
        ...(pane.harness !== undefined ? [`harness=${pane.harness}`] : []),
        ...(pane.dead ? ["dead"] : []),
        ...(pane.active ? ["active"] : []),
      ]
      lines.push(`    ${pane.index} ${pane.pane} ${pane.command} ${pane.cwd}${tags.length > 0 ? ` [${tags.join(", ")}]` : ""}`)
    }
  }
  return `${lines.join("\n")}\n`
}

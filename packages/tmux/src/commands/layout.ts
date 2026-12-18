import { basename } from "node:path"

import { CliError, usageError } from "@ttt/core"
import { LayoutCodec, writeExportedText } from "../layout.ts"
import type { TmuxVerbContext } from "./tmux-context.ts"
import { readTransferFile } from "./transfer.ts"

export const LAYOUT_USAGE = `usage: ttt tmux layout list [--json]
       ttt tmux layout import PATH [--name NAME] [--force]
       ttt tmux layout export NAME PATH [--force]
list prints the stored layout names. import validates the JSONC file, stores its exact bytes and keeps NAME (default: the file stem).
export writes the stored bytes unchanged; it refuses an existing PATH without --force.
--force replaces an existing record or destination file; it never touches another record.`

/** `ttt tmux layout list`: stored layout names. */
export async function listLayouts(ctx: TmuxVerbContext, options: { json?: boolean }): Promise<void> {
  const names = await ctx.records.layoutNames()
  if (options.json === true) process.stdout.write(`${JSON.stringify(names)}\n`)
  else if (names.length === 0) process.stdout.write("ttt: no layouts saved yet (ttt tmux save NAME).\n")
  else process.stdout.write(`${names.join("\n")}\n`)
}

/** `ttt tmux layout import`: validates the JSONC file and stores its exact bytes under NAME (default: the file stem). */
export async function importLayout(ctx: TmuxVerbContext, path: string, options: { name?: string; force?: boolean }): Promise<void> {
  const text = await readTransferFile(path)
  const record = new LayoutCodec().toRecord(text, path)
  const name = options.name ?? basename(path).replace(/\.jsonc?$/, "")
  if (name === "" || name === basename(path)) throw usageError("use --name NAME for a file without a .jsonc extension")
  const saved = await ctx.records.saveLayout(name, record, options.force === true)
  process.stdout.write(`imported layout ${saved.name} revision ${String(saved.revision)}\n`)
}

/** `ttt tmux layout export`: writes the stored bytes unchanged. */
export async function exportLayout(ctx: TmuxVerbContext, name: string, path: string, options: { force?: boolean }): Promise<void> {
  const saved = await ctx.records.readLayout(name)
  if (saved === undefined) throw new CliError(`no layout named ${name}`, 2)
  await writeExportedText(path, saved.content, { force: options.force === true })
  process.stdout.write(`exported layout ${name} to ${path}\n`)
}

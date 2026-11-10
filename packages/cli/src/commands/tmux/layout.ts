import { basename } from "node:path"

import { parseCommandArgs } from "../../args.ts"
import { CliError, usageError } from "../../cli-error.ts"
import { readLayout, saveLayout, withRecords } from "../../client/records.ts"
import { layoutRecord, writeExportedText } from "../../layout.ts"
import type { TmuxVerb } from "../../tmux-context.ts"
import { helpRequested, readTransferFile } from "./transfer.ts"

const USAGE = `usage: ttt tmux layout import PATH [--name NAME] [--force]
       ttt tmux layout export NAME PATH [--force]
import validates the JSONC file, stores its exact bytes and keeps NAME (default: the file stem).
export writes the stored bytes unchanged; it refuses an existing PATH without --force.
--force replaces an existing record or destination file; it never touches another record.`

const IMPORT_OPTIONS = { name: { type: "string" }, force: { type: "boolean", default: false } } as const
const EXPORT_OPTIONS = { force: { type: "boolean", default: false } } as const

/** `ttt tmux layout import|export`: explicit JSONC transfer to and from the application store. */
export const layout: TmuxVerb = async(argv, ctx) => {
  const [command, ...rest] = argv
  if (helpRequested(command, rest, USAGE)) return
  if (command === "import") {
    const { values, positionals } = parseCommandArgs(rest, IMPORT_OPTIONS)
    const [path, ...extra] = positionals
    if (path === undefined || extra.length > 0) throw usageError(USAGE)
    const text = await readTransferFile(path)
    const record = layoutRecord(text, path)
    const name = values.name ?? basename(path).replace(/\.jsonc?$/, "")
    if (name === "" || name === basename(path)) throw usageError("use --name NAME for a file without a .jsonc extension")
    const saved = await withRecords(ctx.binPath, (call) => saveLayout(call, name, record, values.force))
    process.stdout.write(`imported layout ${saved.name} revision ${String(saved.revision)}\n`)
    return
  }
  if (command === "export") {
    const { values, positionals } = parseCommandArgs(rest, EXPORT_OPTIONS)
    const [name, path, ...extra] = positionals
    if (name === undefined || path === undefined || extra.length > 0) throw usageError(USAGE)
    await withRecords(ctx.binPath, async(call) => {
      const saved = await readLayout(call, name)
      if (saved === undefined) throw new CliError(`no layout named ${name}`, 2)
      await writeExportedText(path, saved.content, { force: values.force })
      process.stdout.write(`exported layout ${name} to ${path}\n`)
    })
    return
  }
  throw usageError(USAGE)
}


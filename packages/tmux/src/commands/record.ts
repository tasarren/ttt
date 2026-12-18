import { CliError, parseSessionRecordText, sessionRecordData } from "@ttt/core"
import { writeExportedText } from "../layout.ts"
import type { TmuxVerbContext } from "./tmux-context.ts"
import { readTransferFile } from "./transfer.ts"

export const RECORD_USAGE = `usage: ttt tmux record import PATH [--force]
       ttt tmux record export SESSION PATH [--force]
import validates the session record and stores its exact bytes under its session name.
export writes the stored bytes unchanged; it refuses an existing PATH without --force.
--force replaces an existing record or destination file; it never touches another record.`

/** `ttt tmux record import`: validates a session record file and stores its exact bytes. */
export async function importRecord(ctx: TmuxVerbContext, path: string, options: { force?: boolean }): Promise<void> {
  const text = await readTransferFile(path)
  const parsed = parseSessionRecordText(text, path)
  const saved = await ctx.records.saveSessionRecord(parsed.session, { content: text, data: sessionRecordData(parsed) }, options.force === true)
  process.stdout.write(`imported session record ${saved.session} revision ${String(saved.revision)}\n`)
}

/** `ttt tmux record export`: writes the stored bytes unchanged. */
export async function exportRecord(ctx: TmuxVerbContext, session: string, path: string, options: { force?: boolean }): Promise<void> {
  const saved = await ctx.records.readSessionRecord(session)
  if (saved === undefined) throw new CliError(`no session record for ${session}`, 2)
  await writeExportedText(path, saved.content, { force: options.force === true })
  process.stdout.write(`exported session record ${session} to ${path}\n`)
}


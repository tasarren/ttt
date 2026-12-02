import { parseCommandArgs } from "../../args.ts"
import { CliError, usageError } from "../../cli-error.ts"
import { readSessionRecord, saveSessionRecord, withRecords } from "../../client/records.ts"
import { parseSessionRecordText, sessionRecordData } from "../../session-record.ts"
import { writeExportedText } from "../../layout.ts"
import type { TmuxVerb } from "../../tmux-context.ts"
import { helpRequested, readTransferFile } from "./transfer.ts"

const USAGE = `usage: ttt tmux record import PATH [--force]
       ttt tmux record export SESSION PATH [--force]
import validates the session record and stores its exact bytes under its session name.
export writes the stored bytes unchanged; it refuses an existing PATH without --force.
--force replaces an existing record or destination file; it never touches another record.`

const OPTIONS = { force: { type: "boolean", default: false } } as const

/** `ttt tmux record import|export`: explicit session-record transfer to and from the application store. */
export const record: TmuxVerb = async(argv, ctx) => {
  const [command, ...rest] = argv
  if (helpRequested(command, rest, USAGE)) return
  if (command === "import") {
    const { values, positionals } = parseCommandArgs(rest, OPTIONS)
    const [path, ...extra] = positionals
    if (path === undefined || extra.length > 0) throw usageError(USAGE)
    const text = await readTransferFile(path)
    const parsed = parseSessionRecordText(text, path)
    const saved = await withRecords(ctx.binPath, ctx.snapshot, (call) => saveSessionRecord(call, parsed.session, { content: text, data: sessionRecordData(parsed) }, values.force))
    process.stdout.write(`imported session record ${saved.session} revision ${String(saved.revision)}\n`)
    return
  }
  if (command === "export") {
    const { values, positionals } = parseCommandArgs(rest, OPTIONS)
    const [session, path, ...extra] = positionals
    if (session === undefined || path === undefined || extra.length > 0) throw usageError(USAGE)
    await withRecords(ctx.binPath, ctx.snapshot, async(call) => {
      const saved = await readSessionRecord(call, session)
      if (saved === undefined) throw new CliError(`no session record for ${session}`, 2)
      await writeExportedText(path, saved.content, { force: values.force })
      process.stdout.write(`exported session record ${session} to ${path}\n`)
    })
    return
  }
  throw usageError(USAGE)
}


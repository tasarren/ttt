import { lstatSync } from "node:fs"
import { join } from "node:path"
import { backupStore, restorePath, restoreStore, resumeRestore } from "@ttt/migrations"
import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { acquireOwnership, canonicalHome, isBusy } from "../daemon/ownership.ts"
import { daemonHome } from "../settings.ts"

const USAGE = `usage: ttt db backup PATH
       ttt db restore PATH
       ttt db restore --resume
backup writes a verified snapshot into the new directory PATH (ttt.sqlite, then manifest.json).
restore replaces the application store with a verified backup under a new incarnation. The previous
store is kept beside it and its path is printed. --resume resolves an interrupted restore.
Both need a stopped daemon and never start one. Pending recovery records are not changed.`

/** Stopped-runtime store maintenance under the home's ownership lock. Prints one JSON result. */
export async function db(argv: string[]): Promise<void> {
  const [command, ...args] = argv
  if (command === undefined || ["--help", "-h", "help"].includes(command)) {
    if (args.length > 0) throw usageError(USAGE)
    process.stdout.write(`${USAGE}\n`)
    return
  }
  if (command !== "backup" && command !== "restore") throw usageError(USAGE)
  const { values, positionals } = parseCommandArgs(args, { help: { type: "boolean", short: "h" }, resume: { type: "boolean" } })
  if (values.help) { process.stdout.write(`${USAGE}\n`); return }
  const resume = values.resume === true
  if (command === "backup" ? resume || positionals.length !== 1 : resume === (positionals.length === 1) || positionals.length > 1) throw usageError(USAGE)
  const home = await canonicalHome(daemonHome(), true)
  if (home === undefined) throw new CliError("home unavailable", 4)
  let release: () => void
  try { release = acquireOwnership(home) } catch(error) {
    if (isBusy(error)) throw new CliError("the daemon or another maintenance command owns this home; run ttt daemon stop first", 4)
    throw error
  }
  try {
    const result = command === "backup" ? backupStore({ databasePath: join(home, "ttt.sqlite"), target: positionals[0]!, now: new Date().toISOString() })
      : resume ? resumeRestore(home) : restoreStore({ home, backup: positionals[0]! })
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch(error) {
    if (command === "restore" && lstatSync(restorePath(home), { throwIfNoEntry: false }) !== undefined) {
      throw new CliError(`${error instanceof Error ? error.message : String(error)}; restore record kept: run ttt db restore --resume`, 4)
    }
    throw error
  } finally { release() }
}

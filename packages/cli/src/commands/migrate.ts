import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

import { cleanupLegacy, importBoards, planImport, scanBoards } from "@ttt/migrations"
import type { CleanupConsent, ImportReport } from "@ttt/migrations"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { daemonStatus } from "../daemon/start.ts"
import { copyLegacySettings, resolveSettings } from "../settings.ts"

const MIGRATE_OPTIONS = {
  "dry-run": { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  cleanup: { type: "boolean", default: false },
  backup: { type: "boolean", default: false },
} as const

/** `ttt migrate [--dry-run] [--force] [--cleanup] [--backup]`: offline boards import into the application store. */
export const migrate = async(argv: string[]): Promise<void> => {
  const { values, positionals } = parseCommandArgs(argv, MIGRATE_OPTIONS)
  if (positionals.length > 0) {
    throw usageError("usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]")
  }
  const settings = await resolveSettings()
  const home = settings.home
  const boardsRoot = join(home, "boards")
  if (!existsSync(boardsRoot)) throw new CliError(`no old boards under ${home}`, 1)
  const now = new Date().toISOString()

  if (values["dry-run"]) {
    const scan = scanBoards(boardsRoot)
    const plan = planImport(scan)
    if (plan.blocking.length > 0) throw new CliError(`migration blocked:\n${plan.blocking.join("\n")}`, 1)
    const teammates = plan.teammates.reduce((total, session) => total + session.teammates.length, 0)
    process.stdout.write(`ttt: dry-run: ${plan.sessions.length} session(s), ${teammates} teammate(s) would import; no changes.\n`)
    await reportUntransferred(home)
    return
  }

  const status = await daemonStatus(home)
  if ("state" in status && status.state === "ready") throw new CliError("stop the daemon before migrating: ttt daemon stop", 1)

  let report: ImportReport
  try {
    report = importBoards({ boardsRoot, databasePath: join(home, "ttt.sqlite"), now, ...(values.force ? { force: true } : {}) })
  } catch(error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 1)
  }
  const counts = report.counts
  process.stdout.write(`ttt: imported ${counts.sessions} session(s), ${counts.teammates} teammate(s), ${counts.messages} message(s) from ${report.sourceDigest}.\n`)

  const config = await copyLegacySettings(home)
  if (config.published !== null) process.stdout.write(`ttt: config published ${config.published} (${config.copied.join(", ")}).\n`)
  else if (config.skipped.length > 0) process.stdout.write(`ttt: config left untouched (${config.skipped.map((item) => item.reason).join("; ")}).\n`)
  if (config.stagingCleanupFailure !== null) process.stderr.write(`ttt: config staging cleanup incomplete: ${config.stagingCleanupFailure}\n`)
  await reportUntransferred(home)

  if (!values.backup && !values.cleanup) {
    process.stdout.write("ttt: old boards and settings kept. Pass --backup to archive them, or --cleanup to remove them.\n")
    return
  }
  const consent = values.cleanup ? "yes" as CleanupConsent : await consentToRemove()
  try {
    const outcome = cleanupLegacy(home, { now, backup: values.backup, cleanup: values.cleanup, consent, expectedSourceDigest: report.sourceDigest })
    if (outcome.backup !== null) process.stdout.write(`ttt: archive ${outcome.backup.path} (${outcome.backup.entries} entries, ${outcome.backup.bytes} bytes).\n`)
    if (outcome.removed.length > 0) process.stdout.write(`ttt: removed ${outcome.removed.join(", ")}.\n`)
    else process.stdout.write(`ttt: ${outcome.guidance}.\n`)
  } catch(error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 1)
  }
}

/** The SPEC requires the migration report to name every legacy layout/record left for explicit import. */
async function reportUntransferred(home: string): Promise<void> {
  const layouts = (await names(join(home, "layouts"))).filter((name) => name.endsWith(".jsonc"))
  const sessions = await names(join(home, "sessions"))
  const commands = [
    ...layouts.map((name) => `ttt tmux layout import ${JSON.stringify(join(home, "layouts", name))}`),
    ...sessions.filter((session) => existsSync(join(home, "sessions", session, "session.json")))
      .map((session) => `ttt tmux record import ${JSON.stringify(join(home, "sessions", session, "session.json"))}`),
  ]
  if (commands.length === 0) return
  process.stdout.write(`ttt: untransferred layouts and session records (import explicitly):\n${commands.map((command) => `  ${command}`).join("\n")}\n`)
}

async function names(path: string): Promise<string[]> {
  try { return (await readdir(path)).sort() } catch(error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}

/** DEC-117: only an interactive terminal is asked; --cleanup itself is the consent. */
async function consentToRemove(): Promise<CleanupConsent> {
  if (!process.stdin.isTTY) return "none"
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await rl.question("ttt: remove the old boards and settings after this import? [y/N] ")
    return answer.trim().toLowerCase() === "y" ? "yes" : "no"
  } finally { rl.close() }
}

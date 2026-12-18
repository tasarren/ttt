import { existsSync, lstatSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

import {
  CliError,
  CommandGroup,
  errorMessage,
  isErrno,
  parseCommandArgs,
  storePath,
  usageError,
} from "@ttt/core"
import type { CommandContext, CommandDef, TttModule } from "@ttt/core"

import { backupStore } from "./backup.ts"
import { importBoards } from "./import.ts"
import type { ImportReport } from "./import.ts"
import { cleanupLegacy } from "./legacy/cleanup.ts"
import type { CleanupConsent } from "./legacy/cleanup.ts"
import { planImport } from "./legacy/plan.ts"
import { scanBoards } from "./legacy/scan.ts"
import { restorePath, restoreStore, resumeRestore } from "./restore.ts"

const DB_USAGE = `usage: ttt db backup PATH
       ttt db restore PATH
       ttt db restore --resume
backup writes a verified snapshot into the new directory PATH (ttt.sqlite, then manifest.json).
restore replaces the application store with a verified backup under a new incarnation. The previous
store is kept beside it and its path is printed. --resume resolves an interrupted restore.
Both need a stopped daemon and never start one. Pending recovery records are not changed.`

const MIGRATE_OPTIONS = {
  "dry-run": { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  cleanup: { type: "boolean", default: false },
  backup: { type: "boolean", default: false },
} as const

export interface LegacySettingsResult {
  published: string | null
  copied: string[]
  skipped: { reason: string }[]
  stagingCleanupFailure: string | null
}

/** Optional host callbacks supplied by the CLI composition root so `@ttt/engine` never imports `@ttt/daemon`. */
export interface EngineCommandDeps {
  canonicalHome?: (home: string, create: boolean) => Promise<string | undefined>
  acquireOwnership?: (home: string) => () => void
  isOwnershipBusy?: (error: unknown) => boolean
  isDaemonRunning?: (home: string) => Promise<boolean>
  copyLegacySettings?: (home: string) => Promise<LegacySettingsResult>
}

export function createDbCommand(deps: EngineCommandDeps = {}): CommandDef {
  return {
    name: "db",
    summary: "Backup or restore the SQLite store while the daemon is stopped",
    usage: DB_USAGE,
    group: CommandGroup.Admin,
    needsIdentity: false,
    async run(argv: string[], ctx: CommandContext): Promise<void> {
      const [command, ...args] = argv
      if (command === undefined || ["--help", "-h", "help"].includes(command)) {
        if (args.length > 0) throw usageError(DB_USAGE)
        ctx.stdout.write(`${DB_USAGE}\n`)
        return
      }
      if (command !== "backup" && command !== "restore") throw usageError(DB_USAGE)
      const { values, positionals } = parseCommandArgs(args, { help: { type: "boolean", short: "h" }, resume: { type: "boolean" } })
      if (values.help) {
        ctx.stdout.write(`${DB_USAGE}\n`)
        return
      }
      const resume = values.resume === true
      if (command === "backup" ? resume || positionals.length !== 1 : resume === (positionals.length === 1) || positionals.length > 1) {
        throw usageError(DB_USAGE)
      }
      const home = deps.canonicalHome ? await deps.canonicalHome(ctx.settings.home, true) : ctx.settings.home
      if (home === undefined) throw new CliError("home unavailable", 4)

      let release: (() => void) | undefined
      if (deps.acquireOwnership !== undefined) {
        try {
          release = deps.acquireOwnership(home)
        } catch(error) {
          if (deps.isOwnershipBusy?.(error)) {
            throw new CliError("the daemon or another maintenance command owns this home; run ttt daemon stop first", 4)
          }
          throw error
        }
      }
      try {
        const result = command === "backup"
          ? backupStore({ databasePath: storePath(home), target: positionals[0]!, now: new Date().toISOString() })
          : resume ? resumeRestore(home) : restoreStore({ home, backup: positionals[0]! })
        ctx.stdout.write(`${JSON.stringify(result)}\n`)
      } catch(error) {
        if (command === "restore" && lstatSync(restorePath(home), { throwIfNoEntry: false }) !== undefined) {
          throw new CliError(`${errorMessage(error)}; restore record kept: run ttt db restore --resume`, 4)
        }
        throw error
      } finally {
        release?.()
      }
    },
  }
}

export function createMigrateCommand(deps: EngineCommandDeps = {}): CommandDef {
  return {
    name: "migrate",
    summary: "Import legacy JSON boards into the SQLite store",
    usage: "usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]",
    group: CommandGroup.Admin,
    needsIdentity: false,
    async run(argv: string[], ctx: CommandContext): Promise<void> {
      if (argv.includes("--help") || argv.includes("-h")) {
        ctx.stdout.write("usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]\n")
        return
      }
      const { values, positionals } = parseCommandArgs(argv, MIGRATE_OPTIONS)
      if (positionals.length > 0) {
        throw usageError("usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]")
      }
      const home = ctx.settings.home
      const boardsRoot = join(home, "boards")
      if (!existsSync(boardsRoot)) throw new CliError(`no old boards under ${home}`, 1)
      const now = new Date().toISOString()

      if (values["dry-run"]) {
        const scan = scanBoards(boardsRoot)
        const plan = planImport(scan)
        if (plan.blocking.length > 0) throw new CliError(`migration blocked:\n${plan.blocking.join("\n")}`, 1)
        const teammates = plan.teammates.reduce((total, session) => total + session.teammates.length, 0)
        ctx.stdout.write(`ttt: dry-run: ${plan.sessions.length} session(s), ${teammates} teammate(s) would import; no changes.\n`)
        await reportUntransferred(home, ctx.stdout)
        return
      }

      if (deps.isDaemonRunning && await deps.isDaemonRunning(home)) {
        throw new CliError("stop the daemon before migrating: ttt daemon stop", 1)
      }

      let report: ImportReport
      try {
        report = importBoards({ boardsRoot, databasePath: storePath(home), now, ...(values.force ? { force: true } : {}) })
      } catch(error) {
        throw new CliError(errorMessage(error), 1)
      }
      const counts = report.counts
      ctx.stdout.write(`ttt: imported ${counts.sessions} session(s), ${counts.teammates} teammate(s), ${counts.messages} message(s) from ${report.sourceDigest}.\n`)

      if (deps.copyLegacySettings !== undefined) {
        const config = await deps.copyLegacySettings(home)
        if (config.published !== null) ctx.stdout.write(`ttt: config published ${config.published} (${config.copied.join(", ")}).\n`)
        else if (config.skipped.length > 0) ctx.stdout.write(`ttt: config left untouched (${config.skipped.map((item) => item.reason).join("; ")}).\n`)
        if (config.stagingCleanupFailure !== null) ctx.stderr.write(`ttt: config staging cleanup incomplete: ${config.stagingCleanupFailure}\n`)
      }
      await reportUntransferred(home, ctx.stdout)

      if (!values.backup && !values.cleanup) {
        ctx.stdout.write("ttt: old boards and settings kept. Pass --backup to archive them, or --cleanup to remove them.\n")
        return
      }
      const consent: CleanupConsent = values.cleanup ? "yes" : await consentToRemove(ctx)
      try {
        const outcome = cleanupLegacy(home, {
          now,
          backup: values.backup,
          cleanup: values.cleanup,
          consent,
          expectedSourceDigest: report.sourceDigest,
        })
        if (outcome.backup !== null) {
          ctx.stdout.write(`ttt: archive ${outcome.backup.path} (${outcome.backup.entries} entries, ${outcome.backup.bytes} bytes).\n`)
        }
        if (outcome.removed.length > 0) ctx.stdout.write(`ttt: removed ${outcome.removed.join(", ")}.\n`)
        else ctx.stdout.write(`ttt: ${outcome.guidance}.\n`)
      } catch(error) {
        throw new CliError(errorMessage(error), 1)
      }
    },
  }
}

export function createEngineModule(deps: EngineCommandDeps = {}): TttModule {
  return {
    name: "engine",
    commands: [createDbCommand(deps), createMigrateCommand(deps)],
  }
}

export const engineModule: TttModule = createEngineModule()

async function reportUntransferred(home: string, stdout: NodeJS.WritableStream): Promise<void> {
  const layouts = (await names(join(home, "layouts"))).filter((name) => name.endsWith(".jsonc"))
  const sessions = await names(join(home, "sessions"))
  const commands = [
    ...layouts.map((name) => `ttt tmux layout import ${JSON.stringify(join(home, "layouts", name))}`),
    ...sessions.filter((session) => existsSync(join(home, "sessions", session, "session.json")))
      .map((session) => `ttt tmux record import ${JSON.stringify(join(home, "sessions", session, "session.json"))}`),
  ]
  if (commands.length === 0) return
  stdout.write(`ttt: untransferred layouts and session records (import explicitly):\n${commands.map((command) => `  ${command}`).join("\n")}\n`)
}

async function names(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort()
  } catch(error) {
    if (isErrno(error, "ENOENT")) return []
    throw error
  }
}

async function consentToRemove(ctx: CommandContext): Promise<CleanupConsent> {
  if (!("isTTY" in ctx.stdin && ctx.stdin.isTTY)) return "none"
  const rl = createInterface({ input: ctx.stdin, output: ctx.stderr })
  try {
    const answer = await rl.question("ttt: remove the old boards and settings after this import? [y/N] ")
    return /^y(?:es)?$/i.test(answer.trim()) ? "yes" : "no"
  } finally {
    rl.close()
  }
}

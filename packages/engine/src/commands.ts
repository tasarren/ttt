import { existsSync, lstatSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

import { cliCommand } from "@ttt/cli-kit"
import type { CliModule, CommandDef } from "@ttt/cli-kit"
import {
  CliError,
  errorMessage,
  isErrno,
  storePath,
  usageError,
} from "@ttt/core"
import type { CommandContext } from "@ttt/core"

import { StoreBackup, restorePath } from "./backup.ts"
import { LegacyImporter } from "./import.ts"
import type { ImportReport } from "./import.ts"
import type { CleanupConsent } from "./legacy/cleanup.ts"

const DB_USAGE = `usage: ttt db backup PATH
       ttt db restore PATH
       ttt db restore --resume
backup writes a verified snapshot into the new directory PATH (ttt.sqlite, then manifest.json).
restore replaces the application store with a verified backup under a new incarnation. The previous
store is kept beside it and its path is printed. --resume resolves an interrupted restore.
Both need a stopped daemon and never start one. Pending recovery records are not changed.`

const MIGRATE_USAGE = "usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]"

interface MigrateOptions {
  dryRun?: boolean
  force?: boolean
  cleanup?: boolean
  backup?: boolean
}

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
    build: (scope) => {
      const db = cliCommand("db", DB_USAGE, "Backup or restore the SQLite store while the daemon is stopped")
      db.addCommand(cliCommand("backup", DB_USAGE)
        .argument("<path>")
        .action(async(target: string) => {
          await scope(async(ctx) => {
            await withOwnedStore(deps, ctx, false, (store) => store.create(target, new Date().toISOString()))
          })
        }))
      db.addCommand(cliCommand("restore", DB_USAGE)
        .argument("[path]")
        .option("--resume")
        .action(async(source: string | undefined, options: { resume?: boolean }) => {
          const resume = options.resume === true
          if (resume === (source !== undefined)) throw usageError(DB_USAGE)
          await scope(async(ctx) => {
            await withOwnedStore(deps, ctx, true, (store) => source === undefined ? store.resume() : store.restore(source))
          })
        }))
      return db
    },
  }
}

/** Runs one backup or restore step under the home's ownership lock and prints its JSON result. */
async function withOwnedStore(
  deps: EngineCommandDeps,
  ctx: CommandContext,
  restoring: boolean,
  step: (store: StoreBackup) => unknown,
): Promise<void> {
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
    const result = step(new StoreBackup(home, storePath(home)))
    ctx.stdout.write(`${JSON.stringify(result)}\n`)
  } catch(error) {
    if (restoring && lstatSync(restorePath(home), { throwIfNoEntry: false }) !== undefined) {
      throw new CliError(`${errorMessage(error)}; restore record kept: run ttt db restore --resume`, 4)
    }
    throw error
  } finally {
    release?.()
  }
}

export function createMigrateCommand(deps: EngineCommandDeps = {}): CommandDef {
  return {
    name: "migrate",
    build: (scope) => cliCommand("migrate", MIGRATE_USAGE, "Import legacy JSON boards into the SQLite store")
      .option("--dry-run")
      .option("--force")
      .option("--cleanup")
      .option("--backup")
      .action(async(options: MigrateOptions) => {
        await scope((ctx) => migrate(deps, ctx, options))
      }),
  }
}

async function migrate(deps: EngineCommandDeps, ctx: CommandContext, options: MigrateOptions): Promise<void> {
  const home = ctx.settings.home
  const boardsRoot = join(home, "boards")
  if (!existsSync(boardsRoot)) throw new CliError(`no old boards under ${home}`, 1)
  const now = new Date().toISOString()
  const importer = new LegacyImporter(boardsRoot)

  if (options.dryRun === true) {
    const plan = importer.plan()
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
    report = importer.import({ databasePath: storePath(home), now, force: options.force === true })
  } catch(error) {
    throw new CliError(errorMessage(error), 1)
  }
  const counts = report.counts
  const imported = `${counts.sessions} session(s), ${counts.teammates} teammate(s), ${counts.messages} message(s)`
  ctx.stdout.write(`ttt: imported ${imported} from ${report.sourceDigest}.\n`)

  if (deps.copyLegacySettings !== undefined) {
    const config = await deps.copyLegacySettings(home)
    if (config.published !== null) ctx.stdout.write(`ttt: config published ${config.published} (${config.copied.join(", ")}).\n`)
    else if (config.skipped.length > 0) {
      const reasons = config.skipped.map((item) => item.reason).join("; ")
      ctx.stdout.write(`ttt: config left untouched (${reasons}).\n`)
    }
    if (config.stagingCleanupFailure !== null) ctx.stderr.write(`ttt: config staging cleanup incomplete: ${config.stagingCleanupFailure}\n`)
  }
  await reportUntransferred(home, ctx.stdout)

  const backup = options.backup === true
  const cleanup = options.cleanup === true
  if (!backup && !cleanup) {
    ctx.stdout.write("ttt: old boards and settings kept. Pass --backup to archive them, or --cleanup to remove them.\n")
    return
  }
  const consent: CleanupConsent = cleanup ? "yes" : await consentToRemove(ctx)
  try {
    const outcome = importer.cleanup({ now, backup, cleanup, consent, expectedSourceDigest: report.sourceDigest })
    if (outcome.backup !== null) {
      ctx.stdout.write(`ttt: archive ${outcome.backup.path} (${outcome.backup.entries} entries, ${outcome.backup.bytes} bytes).\n`)
    }
    if (outcome.removed.length > 0) ctx.stdout.write(`ttt: removed ${outcome.removed.join(", ")}.\n`)
    else ctx.stdout.write(`ttt: ${outcome.guidance}.\n`)
  } catch(error) {
    throw new CliError(errorMessage(error), 1)
  }
}

export function createEngineModule(deps: EngineCommandDeps = {}): CliModule {
  return {
    name: "engine",
    commands: [createDbCommand(deps), createMigrateCommand(deps)],
  }
}

export const engineModule: CliModule = createEngineModule()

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

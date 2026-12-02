import { parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import { daemonConfigIfRunning, diskConfig } from "../daemon/start.ts"
import { daemonHome } from "../settings.ts"

const CONFIG_USAGE = `usage: ttt config show|validate
  show       print active daemon settings as JSON (or disk values when stopped)
  validate   check configuration on disk without applying it
Both commands use the daemon-owned config path and never leave a daemon running when stopped.
config.jsonc takes priority over config.json. Use --help on either command.`

/** Daemon-owned config diagnostics (DEC-170); neither command writes a file or leaves a daemon running. */
export async function config(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    if (args.length > 0) throw usageError(CONFIG_USAGE)
    process.stdout.write(`${CONFIG_USAGE}\n`)
    return
  }
  if (command !== "show" && command !== "validate") throw usageError(CONFIG_USAGE)
  const { values, positionals } = parseCommandArgs(args, { help: { type: "boolean", short: "h" } })
  if (positionals.length > 0) throw usageError(`ttt config ${command} accepts no positional arguments`)
  if (values.help) {
    process.stdout.write(`${CONFIG_USAGE}\n`)
    return
  }
  const home = daemonHome()
  if (command === "validate") {
    process.stdout.write(await diskConfig(home, "validate", binPath))
    return
  }
  const active = await daemonConfigIfRunning(home)
  if (active !== null) {
    process.stdout.write(`${JSON.stringify({ source: "active", home: active.home, file: active.file, configRevision: active.configRevision, ...active.settings }, null, 2)}\n`)
    return
  }
  process.stdout.write(await diskConfig(home, "show", binPath))
}

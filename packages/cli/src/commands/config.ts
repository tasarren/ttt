import { parseCommandArgs, usageError } from "@ttt/core"
import { daemonConfig, daemonHome, daemonStatus, loadDaemonConfig } from "@ttt/daemon"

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
    const loaded = await loadDaemonConfig(home)
    const deprecated = loaded.deprecated.length === 0
      ? ""
      : `ttt: ignored retired settings ${loaded.deprecated.join(", ")}: normal mail now wakes at turn end; remove them\n`
    process.stdout.write(`Configuration valid.\n${deprecated}`)
    return
  }
  const status = await daemonStatus(home)
  if (status.state !== "stopped" && status.state !== "unreachable") {
    const active = await daemonConfig(home, binPath)
    process.stdout.write(`${JSON.stringify({ source: "active", home: active.home, file: active.file, configRevision: active.configRevision, ...active.settings }, null, 2)}\n`)
    return
  }
  const loaded = await loadDaemonConfig(home)
  process.stdout.write(`${JSON.stringify({ source: "disk", home: loaded.home, file: loaded.file, configRevision: loaded.configRevision, ...loaded.serialized }, null, 2)}\n`)
}

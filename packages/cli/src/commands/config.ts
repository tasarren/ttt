import { cliCommand } from "@ttt/core"
import { daemonConfig, daemonHome, daemonStatus, loadDaemonConfig } from "@ttt/daemon"
import type { Command } from "commander"

const CONFIG_USAGE = `usage: ttt config show|validate
  show       print active daemon settings as JSON (or disk values when stopped)
  validate   check configuration on disk without applying it
Both commands use the daemon-owned config path and never leave a daemon running when stopped.
config.jsonc takes priority over config.json. Use --help on either command.`

/** Daemon-owned config diagnostics (DEC-170); neither command writes a file or leaves a daemon running. */
export function configCommand(binPath: string): Command {
  const config = cliCommand("config", CONFIG_USAGE, "read-only local configuration diagnostics")
  config.addCommand(cliCommand("validate", CONFIG_USAGE).action(validate))
  config.addCommand(cliCommand("show", CONFIG_USAGE).action(() => show(binPath)))
  return config
}

async function validate(): Promise<void> {
  const loaded = await loadDaemonConfig(daemonHome())
  const deprecated = loaded.deprecated.length === 0
    ? ""
    : `ttt: ignored retired settings ${loaded.deprecated.join(", ")}: normal mail now wakes at turn end; remove them\n`
  process.stdout.write(`Configuration valid.\n${deprecated}`)
}

async function show(binPath: string): Promise<void> {
  const home = daemonHome()
  const status = await daemonStatus(home)
  if (status.state !== "stopped" && status.state !== "unreachable") {
    const active = await daemonConfig(home, binPath)
    const shown = { source: "active", home: active.home, file: active.file, configRevision: active.configRevision, ...active.settings }
    process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`)
    return
  }
  const loaded = await loadDaemonConfig(home)
  const shown = { source: "disk", home: loaded.home, file: loaded.file, configRevision: loaded.configRevision, ...loaded.serialized }
  process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`)
}

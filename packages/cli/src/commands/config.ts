import { parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import { resolveSettings } from "../settings.ts"

export const CONFIG_USAGE = `usage: ttt config show|validate
  show       print validated effective configuration as JSON
  validate   check configuration and report success
Both commands are local and read-only. They do not start a daemon or use tmux.
config.jsonc takes priority over config.json. Use --help on either command.`

/** Local diagnostics share the invocation settings boundary; neither command writes a file. */
export async function config(argv: string[]): Promise<void> {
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
  const { path: _path, currentPane: _pane, lock: _lock, boardRoot: _boards, ...effective } = await resolveSettings()
  process.stdout.write(command === "validate" ? "Configuration valid.\n"
    : `${JSON.stringify(effective, (_key, value: unknown) => value instanceof RegExp ? { source: value.source, flags: value.flags } : value, 2)}\n`)
}

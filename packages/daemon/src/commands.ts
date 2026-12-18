import { CliError, CommandGroup, parseCommandArgs, usageError } from "@ttt/core"
import type { CommandContext, CommandDef, TttModule } from "@ttt/core"

import { loadDaemonConfig, serializeRuntimeSettings } from "./settings.ts"
import { daemonConfig, daemonStatus, restartDaemon, startDaemon, stopDaemon } from "./start.ts"

const DAEMON_USAGE = "usage: ttt daemon start|stop|restart|status"
const CONFIG_USAGE = "usage: ttt config show|validate"
const RECOVER_USAGE = "usage: ttt recover list|show"

export const daemonCommand: CommandDef = {
  name: "daemon",
  summary: "Start, stop, restart, or inspect the ttt daemon",
  usage: DAEMON_USAGE,
  group: CommandGroup.Admin,
  needsIdentity: false,
  async run(argv: string[], ctx: CommandContext): Promise<void> {
    const [sub, ...rest] = argv
    if (sub === undefined || ["--help", "-h", "help"].includes(sub)) {
      ctx.stdout.write(`${DAEMON_USAGE}\n`)
      return
    }
    if (rest.length > 0) throw usageError(DAEMON_USAGE)
    const home = ctx.settings.home
    switch (sub) {
      case "status": {
        const result = await daemonStatus(home)
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return
      }
      case "start": {
        const result = await startDaemon({ home, binPath: ctx.binPath })
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return
      }
      case "stop": {
        await stopDaemon(home)
        ctx.stdout.write("stopped\n")
        return
      }
      case "restart": {
        const result = await restartDaemon({ home, binPath: ctx.binPath })
        ctx.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return
      }
      default:
        throw usageError(DAEMON_USAGE)
    }
  },
}

export const configCommand: CommandDef = {
  name: "config",
  summary: "Show active or disk configuration, or validate the config file",
  usage: CONFIG_USAGE,
  group: CommandGroup.Admin,
  needsIdentity: false,
  async run(argv: string[], ctx: CommandContext): Promise<void> {
    const [sub, ...rest] = argv
    if (sub === undefined || ["--help", "-h", "help"].includes(sub)) {
      ctx.stdout.write(`${CONFIG_USAGE}\n`)
      return
    }
    parseCommandArgs(rest, {})
    const home = ctx.settings.home
    if (sub === "validate") {
      const loaded = await loadDaemonConfig(home)
      ctx.stdout.write(`${JSON.stringify({ valid: true, file: loaded.file, configRevision: loaded.configRevision, deprecated: loaded.deprecated }, null, 2)}\n`)
      return
    }
    if (sub === "show") {
      const status = await daemonStatus(home)
      if (status.state !== "stopped" && status.state !== "unreachable") {
        const active = await daemonConfig(home, ctx.binPath)
        ctx.stdout.write(`${JSON.stringify({ source: "active", file: active.file, configRevision: active.configRevision, settings: active.settings }, null, 2)}\n`)
        return
      }
      const loaded = await loadDaemonConfig(home)
      ctx.stdout.write(`${JSON.stringify({ source: "disk", file: loaded.file, configRevision: loaded.configRevision, settings: serializeRuntimeSettings(loaded.settings) }, null, 2)}\n`)
      return
    }
    throw usageError(CONFIG_USAGE)
  },
}

export const recoverCommand: CommandDef = {
  name: "recover",
  summary: "Inspect pending client recovery envelopes",
  usage: RECOVER_USAGE,
  group: CommandGroup.Admin,
  needsIdentity: false,
  async run(argv: string[], ctx: CommandContext): Promise<void> {
    const [sub] = argv
    if (sub === undefined || ["--help", "-h", "help"].includes(sub)) {
      ctx.stdout.write(`${RECOVER_USAGE}\n`)
      return
    }
    throw new CliError(`recover ${sub} requires the CLI recovery runner`, 2)
  },
}

export const daemonModule: TttModule = {
  name: "daemon",
  commands: [daemonCommand, configCommand, recoverCommand],
}

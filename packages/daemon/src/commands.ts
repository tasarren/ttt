import { cliCommand } from "@ttt/cli-kit"
import type { CommandDef } from "@ttt/cli-kit"
import type { CommandContext } from "@ttt/core"

import { daemonStatus, restartDaemon, startDaemon, stopDaemon } from "./start.ts"

export const DAEMON_USAGE = "usage: ttt daemon start|status|stop|restart\n       ttt --daemon (foreground)"

/** Each verb prints its lifecycle result as one JSON line. */
const VERBS: Readonly<Record<string, (ctx: CommandContext) => Promise<unknown>>> = {
  start: (ctx) => startDaemon({ home: ctx.settings.home, binPath: ctx.binPath }),
  status: (ctx) => daemonStatus(ctx.settings.home),
  stop: (ctx) => stopDaemon(ctx.settings.home),
  restart: (ctx) => restartDaemon({ home: ctx.settings.home, binPath: ctx.binPath }),
}

/** `ttt daemon start|status|stop|restart`: the shared SQLite owner's lifecycle. */
export const daemonCommand: CommandDef = {
  name: "daemon",
  build: (scope) => {
    const daemon = cliCommand("daemon", DAEMON_USAGE, "shared SQLite owner lifecycle")
    for (const [name, verb] of Object.entries(VERBS)) {
      daemon.addCommand(cliCommand(name, DAEMON_USAGE).action(async() => {
        await scope(async(ctx) => {
          ctx.stdout.write(`${JSON.stringify(await verb(ctx))}\n`)
        })
      }))
    }
    return daemon
  },
}

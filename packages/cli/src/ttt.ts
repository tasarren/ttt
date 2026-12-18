#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"

import { CliError, errorMessage } from "./cli-error.ts"
import { config } from "./commands/config.ts"
import { db } from "./commands/db.ts"
import { hook } from "./commands/hook.ts"
import { join } from "./commands/join.ts"
import { recover } from "./commands/recover.ts"
import { session } from "./commands/session.ts"
import { setup } from "./commands/setup.ts"
import { candidate, guardian } from "./daemon/guardian.ts"
import { daemonStatus, restartDaemon, startDaemon, stopDaemon } from "./daemon/start.ts"
import { main } from "./main.ts"
import { isUuid } from "./protocol.ts"
import { daemonHome, loadDaemonConfig } from "./settings.ts"

const DAEMON_USAGE = "usage: ttt daemon start|status|stop|restart\n       ttt --daemon (foreground)"

async function run(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === "recover") {
    await recover(args, binPath)
    return
  }
  if (command === "config") {
    await config(args, binPath)
    return
  }
  if (command === "db") { await db(args); return }
  if (command === "hook") { await hook(args, binPath); return }
  if (command === "join") { await join(args, binPath); return }
  if (command === "session") { await session(args, binPath); return }
  if (command === "setup") { await setup(args); return }
  if (command === "--ttt-config-disk") {
    const [home, mode] = args
    if (args.length !== 2 || !home?.startsWith("/") || mode !== "show" && mode !== "validate") throw new CliError("invalid internal config arguments", 2)
    const loaded = await loadDaemonConfig(home)
    const deprecated = loaded.deprecated.length === 0 ? "" : `ttt: ignored retired settings ${loaded.deprecated.join(", ")}: normal mail now wakes at turn end; remove them\n`
    process.stdout.write(mode === "validate" ? `Configuration valid.\n${deprecated}`
      : `${JSON.stringify({ source: "disk", home: loaded.home, file: loaded.file, configRevision: loaded.configRevision, ...loaded.serialized }, null, 2)}\n`)
    return
  }
  if (command === "--ttt-guardian" || command === "--ttt-candidate") {
    const [home, instanceId, flag, replaceInstanceId] = args
    const replacing = args.length === 4 && flag === "--replace" && isUuid(replaceInstanceId)
    if ((args.length !== 2 && !replacing) || !home?.startsWith("/") || !isUuid(instanceId)) {
      throw new CliError("invalid internal startup arguments", 2)
    }
    const options = { home, instanceId, binPath, ...(replacing ? { replaceInstanceId } : {}) }
    if (command === "--ttt-guardian") await guardian(options)
    else await candidate(options)
    return
  }
  if (command === "daemon" || command === "--daemon") {
    if (args.includes("--help") || args.includes("-h") || command === "daemon" && args.length === 0) {
      process.stdout.write(`${DAEMON_USAGE}\n`)
      return
    }
    if (command === "--daemon") {
      if (args.length !== 0) throw new CliError(DAEMON_USAGE, 2)
      await candidate({ home: daemonHome(), instanceId: randomUUID(), binPath }, true)
      return
    }
    if (args.length !== 1) throw new CliError(DAEMON_USAGE, 2)
    let result: unknown
    switch (args[0]) {
      case "status": result = await daemonStatus(daemonHome()); break
      case "stop": result = await stopDaemon(daemonHome()); break
      case "start": result = await startDaemon({ home: daemonHome(), binPath }); break
      case "restart": result = await restartDaemon({ home: daemonHome(), binPath }); break
      default: throw new CliError(DAEMON_USAGE, 2)
    }
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  await main(argv, binPath)
}

try {
  await run(process.argv.slice(2), resolve(process.argv[1]!))
} catch(error) {
  process.stderr.write(`ttt: ${errorMessage(error)}\n`)
  process.exitCode = error instanceof CliError ? error.exitCode : 1
}

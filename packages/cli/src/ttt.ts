#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"

import { CliError } from "./cli-error.ts"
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
import { daemonHome, daemonSettings } from "./settings.ts"

const DAEMON_USAGE = "usage: ttt daemon start|status|stop|restart\n       ttt --daemon (foreground)"

async function run(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === "recover") {
    await recover(args, binPath)
    return
  }
  if (command === "config") {
    await config(args)
    return
  }
  if (command === "db") { await db(args); return }
  if (command === "hook") { await hook(args, binPath); return }
  if (command === "join") { await join(args, binPath); return }
  if (command === "session") { await session(args, binPath); return }
  if (command === "setup") { await setup(args); return }
  if (command === "--ttt-guardian" || command === "--ttt-candidate") {
    const [home, instanceId, configRevision] = args
    if (args.length !== 3 || !home?.startsWith("/") || !isUuid(instanceId)
      || configRevision === undefined || !/^[0-9a-f]{64}$/.test(configRevision)) throw new CliError("invalid internal startup arguments", 2)
    const options = { home, instanceId, configRevision, binPath }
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
      await candidate({ ...await daemonSettings(), instanceId: randomUUID(), binPath }, true)
      return
    }
    if (args.length !== 1) throw new CliError(DAEMON_USAGE, 2)
    let result: unknown
    switch (args[0]) {
      case "status": result = await daemonStatus(daemonHome()); break
      case "stop": result = await stopDaemon(daemonHome()); break
      case "start": result = await startDaemon({ ...await daemonSettings(), binPath }); break
      case "restart": result = await restartDaemon({ ...await daemonSettings(), binPath }); break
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
  process.stderr.write(`ttt: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = error instanceof CliError ? error.exitCode : 1
}

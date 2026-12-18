#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"

import { CliError, errorMessage } from "@ttt/core"
import type { CommandContext } from "@ttt/core"
import {
  acquireOwnership,
  callerEnv,
  canonicalHome,
  copyLegacySettings,
  daemonHome,
  daemonStatus,
  defaultRuntimeSettings,
  guardian,
  isBusy,
  isUuid,
  loadDaemonConfig,
  restartDaemon,
  setupPaths,
  startDaemon,
  stopDaemon,
} from "@ttt/daemon"
import { createDbCommand, createMigrateCommand } from "@ttt/engine"
import { EventBus, EventSource } from "@ttt/events"
import { createSetupCommand } from "@ttt/harnesses"

import { config } from "./commands/config.ts"
import { hook } from "./commands/hook.ts"
import { join } from "./commands/join.ts"
import { recover } from "./commands/recover.ts"
import { session } from "./commands/session.ts"
import { runDaemonCandidate } from "./daemon-entry.ts"
import { main } from "./main.ts"

const DAEMON_USAGE = "usage: ttt daemon start|status|stop|restart\n       ttt --daemon (foreground)"

function standaloneContext(binPath: string): CommandContext {
  const env = callerEnv()
  return {
    settings: { ...defaultRuntimeSettings(), ...env },
    snapshot: null,
    binPath,
    session: "",
    senderName: "",
    windowName: "",
    senderPane: env.currentPane ?? "",
    actor: null,
    claim: null,
    claimed: false,
    client: null,
    records: null,
    bus: new EventBus({ source: EventSource.Cli }),
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
  }
}

const dbCommand = createDbCommand({
  canonicalHome,
  acquireOwnership,
  isOwnershipBusy: isBusy,
})

const migrateCommand = createMigrateCommand({
  isDaemonRunning: async(home) => {
    const status = await daemonStatus(home)
    return "state" in status && status.state === "ready"
  },
  copyLegacySettings,
})

const setupCommand = createSetupCommand(() => setupPaths())

async function run(argv: string[], binPath: string): Promise<void> {
  const [command, ...args] = argv
  if (command === "recover") { await recover(args, binPath); return }
  if (command === "config") { await config(args, binPath); return }
  if (command === "db") { await dbCommand.run(args, standaloneContext(binPath)); return }
  if (command === "migrate") { await migrateCommand.run(args, standaloneContext(binPath)); return }
  if (command === "setup") { await setupCommand.run(args, standaloneContext(binPath)); return }
  if (command === "hook") { await hook(args, binPath); return }
  if (command === "join") { await join(args, binPath); return }
  if (command === "session") { await session(args, binPath); return }
  if (command === "--ttt-config-disk") {
    const [home, mode] = args
    if (args.length !== 2 || !home?.startsWith("/") || (mode !== "show" && mode !== "validate")) {
      throw new CliError("invalid internal config arguments", 2)
    }
    const loaded = await loadDaemonConfig(home)
    const deprecated = loaded.deprecated.length === 0
      ? ""
      : `ttt: ignored retired settings ${loaded.deprecated.join(", ")}: normal mail now wakes at turn end; remove them\n`
    process.stdout.write(
      mode === "validate"
        ? `Configuration valid.\n${deprecated}`
        : `${JSON.stringify({ source: "disk", home: loaded.home, file: loaded.file, configRevision: loaded.configRevision, ...loaded.serialized }, null, 2)}\n`,
    )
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
    else await runDaemonCandidate(options)
    return
  }
  if (command === "daemon" || command === "--daemon") {
    if (args.includes("--help") || args.includes("-h") || (command === "daemon" && args.length === 0)) {
      process.stdout.write(`${DAEMON_USAGE}\n`)
      return
    }
    if (command === "--daemon") {
      if (args.length !== 0) throw new CliError(DAEMON_USAGE, 2)
      await runDaemonCandidate({ home: daemonHome(), instanceId: randomUUID(), binPath }, true)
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

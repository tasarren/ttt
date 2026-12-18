import { randomUUID } from "node:crypto"

import { cliCommand, runCommand } from "@ttt/cli-kit"
import type { CommandDef, CommandScope } from "@ttt/cli-kit"
import { CliError, CliEvent, ModuleRegistry, TTT_VERSION } from "@ttt/core"
import type { CommandContext, ConfigSectionParser } from "@ttt/core"
import {
  DaemonConfig,
  HomeOwnership,
  callerEnv,
  daemonCommand,
  daemonHome,
  daemonStatus,
  defaultRuntimeSettings,
  guardian,
  isBusy,
  isUuid,
  loadClientSettings,
  setupPaths,
} from "@ttt/daemon"
import { createDbCommand, createMigrateCommand } from "@ttt/engine"
import { EventBus, EventSource } from "@ttt/events"
import { createHarnessesModule, parseHarnessesJson, saveAntigravityRoute } from "@ttt/harnesses"
import { TMUX_DISABLED, TMUX_USAGE, createTmuxModule, parseTmuxConfig, tmuxEnabled } from "@ttt/tmux"
import type { Command } from "commander"

import { closeContext, createCallerContext, directory, openApi, withBase } from "./cli-context.ts"
import type { CliContext, CliScopes } from "./cli-context.ts"
import { cancelCommand } from "./commands/cancel.ts"
import { configCommand } from "./commands/config.ts"
import { readCommand } from "./commands/inbox.ts"
import { joinCommand } from "./commands/join.ts"
import { leaveCommand } from "./commands/leave.ts"
import { recoverCommand } from "./commands/recover.ts"
import { retiredReplyCommand, sendCommand } from "./commands/send.ts"
import { sessionCommand } from "./commands/session.ts"
import { teammateCommand } from "./commands/teammate.ts"
import { threadCommand } from "./commands/thread.ts"
import { threadsCommand } from "./commands/threads.ts"
import { whoamiCommand } from "./commands/whoami.ts"
import { runDaemonCandidate } from "./daemon-entry.ts"

/** Commands that only read: no receipt changes, so no badge to refresh. */
const READ_ONLY: ReadonlySet<string> = new Set(["threads", "whoami"])

/** Internal flags the daemon launcher passes to this binary; never shown in help. */
const InternalFlag = {
  ConfigDisk: "--ttt-config-disk",
  Guardian: "--ttt-guardian",
  Candidate: "--ttt-candidate",
  Foreground: "--daemon",
} as const

/** Statically registered config parsers (3A): always active even when `tmux.enabled` is false. */
function staticConfigParsers(): ReadonlyMap<string, ConfigSectionParser> {
  return new Map<string, ConfigSectionParser>([
    ["tmux", parseTmuxConfig],
    ["harnesses", parseHarnessesJson],
  ])
}

const USAGE = `ttt — durable, batched messaging between teammates of one session

agents:
  ttt join [SESSION] [--name NAME] [--replace]  bind this chat (claude|codex|opencode|antigravity|shell) to a teammate
  ttt leave [--handoff PATH]                    end this chat's and pane's binding; the next join prints PATH
  ttt whoami                                    your session and name
  ttt teammate rename NEWNAME                   rename yourself; ID and mail stay
  ttt teammate list [--session S | --all] [--offline] [--json]   seated teammates (--offline: all names)
  ttt send TARGET... [options] -- 'MESSAGE'     your open unnamed thread with exactly them, else a new one
  ttt send --all [options] -- 'MESSAGE'         every seated teammate of your session
  ttt send TARGET [options] --file PATH         (or pipe the body on stdin)
  ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]   desktop notice for the owner
  ttt thread new NAME --with A,B [--to A] [options] -- 'MESSAGE'   a new named thread
  ttt thread T.M reply [--all | --to A,B] [--reopen] [options] -- 'MESSAGE'   to that message's sender (--all: thread)
  ttt thread T send [--to A,B] [options] -- 'MESSAGE'   a new point to the thread's participants
  ttt thread T add NAME...                      a newcomer joins (one no-reply note to them)
  ttt thread T [--headers-only|--full]          newest message with receipts (--full: all)
  ttt thread T --name TEXT | --close | --reopen
  ttt read [--max COUNT] [--peek] [--latest] [--headers-only]
  ttt read --count                              unread count, plus sender warnings
  ttt read --wait [--timeout SECONDS]           block until mail arrives, then print it
  ttt cancel MESSAGE_ID...                      retract your unread messages
  ttt threads [--session S] [--state open|closed|stale] [--with NAME] [--op NAME] [--max N] [--json]

sessions:
  ttt session create [--name NAME]
  ttt session rename [OLD] NEW                  ttt session list

tmux:
${TMUX_USAGE}

message options:
  --no-reply      the recipient does not need to reply; it is settled once read
  --urgent        notify the target now; read the full message with ttt read
  --ttl SECONDS   unread receipts lapse to superseded after SECONDS (1..2592000)
  --file PATH     read the message body from PATH
  --wait          block until the recipient replies in this thread, then print the reply
  --timeout SEC   how long --wait blocks (default settings.wait.seconds, max settings.wait.maxSeconds)

Shell-quote bodies and names. -- ends options, not shell parsing.
IDs: T20261217-4 is a thread, T20261217-4.3 its third message; old ttt-... IDs still work.
Reply only to mail marked "reply needed"; never reply just to close a thread (idle threads close by themselves).
Cancel retracts your message from recipients who had not read it.
Identity comes from "ttt join" (chat ID) or the registered tmux pane. Targets are NAME, or SESSION:NAME
in another session. send --all reaches every seated teammate of your session except you and W-N names.
Admin commands: ttt help admin. Settings: ~/.ttt/config.jsonc`

const ADMIN_USAGE = `ttt admin commands

  ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]   install or remove the TTT hooks (none: all installed)
  ttt daemon start|status|stop|restart          shared SQLite owner lifecycle
  ttt --daemon                                  run the owner in the foreground
  ttt config show|validate                      read-only local configuration diagnostics
  ttt recover list|show|retry                   inspect or retry exact saved requests
  ttt db backup PATH | restore PATH | restore --resume   store backup and restore
  ttt migrate [--dry-run] [--force] [--cleanup] [--backup]
  ttt --version                                 print the package version`

/**
 * The `ttt` composition root: mounts every command subtree (including `@ttt/harnesses` `setup` + `hook`
 * and `@ttt/tmux` `tmux`/`quiet`/`create-session`), registers static `configParsers`, builds one
 * `ModuleRegistry` per invocation, and flushes the CLI event bus before exit.
 */
export class TttApp {
  private readonly binPath: string
  private readonly configParsers: ReadonlyMap<string, ConfigSectionParser>
  private readonly harnesses = createHarnessesModule({ resolveSetupPaths: () => setupPaths() })
  private readonly tmux = createTmuxModule()
  private argv: readonly string[] = []

  constructor(binPath: string) {
    this.binPath = binPath
    this.configParsers = staticConfigParsers()
  }

  async run(argv: string[]): Promise<void> {
    this.argv = argv
    if (await this.runInternal(argv)) return
    await runCommand(this.program(), argv)
  }

  private async buildRegistry(settings?: Parameters<typeof tmuxEnabled>[0], env?: Parameters<typeof tmuxEnabled>[1]): Promise<ModuleRegistry> {
    const registry = new ModuleRegistry()
    registry.add(this.harnesses)
    if (settings !== undefined && await tmuxEnabled(settings, env)) {
      registry.add(this.tmux)
    }
    return registry
  }

  private program(): Command {
    const scopes: CliScopes = { caller: (run) => this.callerScope(run), base: (run) => this.baseScope(run) }
    const standalone: CommandScope = (run) => this.standaloneScope(run)
    const program = cliCommand("ttt", USAGE)
      .version(TTT_VERSION, "--version")
      .helpCommand(false)
      .enablePositionalOptions()

    const moduleCommands: Command[] = [
      ...(this.tmux.commands ?? []).map((command) => command.build((run) => this.tmuxScope(run))),
      ...(this.harnesses.commands ?? []).map((command) => command.build(standalone)),
    ]

    const commands: Command[] = [
      sendCommand(scopes),
      retiredReplyCommand(),
      cancelCommand(scopes),
      readCommand(scopes),
      threadCommand(scopes),
      threadsCommand(scopes),
      whoamiCommand(scopes),
      teammateCommand(scopes),
      leaveCommand(scopes),
      joinCommand(scopes),
      sessionCommand(scopes),
      configCommand(this.binPath, this.configParsers),
      recoverCommand(this.binPath),
      this.helpCommand(),
      ...moduleCommands,
      ...this.adminCommands().map((command) => command.build(standalone)),
    ]
    for (const command of commands) program.addCommand(command)
    return program
  }

  private adminCommands(): CommandDef[] {
    return [
      daemonCommand,
      createDbCommand({
        canonicalHome: (home, create) => HomeOwnership.canonical(home, create),
        acquireOwnership: (home) => new HomeOwnership(home).acquire(),
        isOwnershipBusy: isBusy,
      }),
      createMigrateCommand({
        isDaemonRunning: async(home) => {
          const status = await daemonStatus(home)
          return "state" in status && status.state === "ready"
        },
        copyLegacySettings: (home) => DaemonConfig.copyLegacy(home),
      }),
    ]
  }

  private helpCommand(): Command {
    return cliCommand("help", USAGE).argument("[topic]").action((topic: string | undefined) => {
      process.stdout.write(`${topic === "admin" ? ADMIN_USAGE : USAGE}\n`)
    })
  }

  /** The calling teammate's context; a mutating command then refreshes badges through `cli.command.finished`. */
  private async callerScope(run: (ctx: CliContext) => Promise<void>): Promise<void> {
    const env = callerEnv()
    const client = await loadClientSettings(env, this.binPath)
    const registry = await this.buildRegistry(client.settings, env)
    const ctx = await createCallerContext(registry, this.binPath)
    try {
      await saveAntigravityRoute(ctx.settings)
      await run(ctx)
      const [command = ""] = this.argv
      const mutating = !READ_ONLY.has(command)
      const found = mutating && ctx.session !== "" ? await directory(ctx, true).catch(() => undefined) : undefined
      ctx.bus.emit(CliEvent.CommandFinished, {
        command,
        mutating,
        session: ctx.session,
        ...(found === undefined ? {} : { directory: found }),
      })
      await ctx.bus.flush()
    } finally {
      await closeContext(ctx)
    }
  }

  /** Settings and a daemon connection without a caller identity: join, session, teammate list. */
  private async baseScope(run: (ctx: CliContext) => Promise<void>): Promise<void> {
    const env = callerEnv()
    const client = await loadClientSettings(env, this.binPath)
    const registry = await this.buildRegistry(client.settings, env)
    await withBase(client, registry, this.binPath, run)
  }

  /** `ttt tmux` verbs: refused when the module is disabled, else run with the daemon's records client. */
  private async tmuxScope(run: (ctx: CommandContext) => Promise<void>): Promise<void> {
    const env = callerEnv()
    const client = await loadClientSettings(env, this.binPath)
    if (!await tmuxEnabled(client.settings, env)) throw new CliError(TMUX_DISABLED, 2)
    const registry = await this.buildRegistry(client.settings, env)
    await withBase(client, registry, this.binPath, async(ctx) => {
      await openApi(ctx)
      await run(ctx)
    })
  }

  /** Lazy standalone scope for admin/setup/hook commands: opens a daemon connection only when `ctx.connect()` is called. */
  private async standaloneScope(run: (ctx: CommandContext) => Promise<void>): Promise<void> {
    const env = callerEnv()
    let opened: CliContext | undefined
    const ctx: CommandContext = {
      settings: { ...defaultRuntimeSettings(), ...env },
      snapshot: null,
      binPath: this.binPath,
      session: "",
      senderName: "",
      actor: null,
      claim: null,
      claimed: false,
      client: null,
      records: null,
      bus: new EventBus({ source: EventSource.Cli }),
      stdout: process.stdout,
      stderr: process.stderr,
      stdin: process.stdin,
      connect: async() => {
        if (opened !== undefined) return
        const client = await loadClientSettings(env, this.binPath)
        const registry = await this.buildRegistry(client.settings, env)
        const base: CliContext = {
          settings: client.settings,
          snapshot: { configRevision: client.configRevision, instanceId: client.instanceId },
          binPath: this.binPath,
          session: "",
          senderName: "",
          via: "standalone",
          claim: null,
          actor: null,
          api: null,
          client: null,
          records: null,
          directory: null,
          claimed: false,
          bus: ctx.bus,
          registry,
          stdout: ctx.stdout,
          stderr: ctx.stderr,
          stdin: ctx.stdin,
        }
        registry.registerCliSubscribers(ctx.bus, base)
        await openApi(base)
        if (env.chats.length === 0 && env.currentPane !== undefined) {
          for (const resolver of registry.callerResolvers()) {
            const resolved = await resolver(env, base).catch(() => null)
            if (resolved !== null) {
              base.session = resolved.session
              base.senderName = resolved.senderName
              base.via = resolved.via
              base.claim = resolved.claim
              base.actor = resolved.actor
              break
            }
          }
        }
        opened = base
        ctx.settings = base.settings
        ctx.snapshot = base.snapshot
        ctx.session = base.session
        ctx.senderName = base.senderName
        ctx.claim = base.claim
        ctx.actor = base.actor
        ctx.client = base.client
        ctx.records = base.records
      },
    }
    try {
      await run(ctx)
      await ctx.bus.flush()
    } finally {
      if (opened !== undefined) await closeContext(opened)
    }
  }

  /** Runs an internal daemon-launcher flag; false when ARGV is a normal command line. */
  private async runInternal(argv: string[]): Promise<boolean> {
    const [flag, ...args] = argv
    switch (flag) {
      case InternalFlag.ConfigDisk:
        await this.configFromDisk(args)
        return true
      case InternalFlag.Guardian:
      case InternalFlag.Candidate:
        await this.startOwner(flag, args)
        return true
      case InternalFlag.Foreground:
        if (args.length !== 0) throw new CliError("usage: ttt --daemon", 2)
        await runDaemonCandidate({ home: daemonHome(), instanceId: randomUUID(), binPath: this.binPath }, true)
        return true
      default:
        return false
    }
  }

  private async configFromDisk(args: string[]): Promise<void> {
    const [home, mode] = args
    if (args.length !== 2 || home?.startsWith("/") !== true || (mode !== "show" && mode !== "validate")) {
      throw new CliError("invalid internal config arguments", 2)
    }
    const loaded = await DaemonConfig.load(home, this.configParsers)
    if (mode === "validate") {
      const deprecated = loaded.deprecated.length === 0
        ? ""
        : `ttt: ignored retired settings ${loaded.deprecated.join(", ")}: normal mail now wakes at turn end; remove them\n`
      process.stdout.write(`Configuration valid.\n${deprecated}`)
      return
    }
    const shown = { source: "disk", home: loaded.home, file: loaded.file, configRevision: loaded.configRevision, ...loaded.serialized }
    process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`)
  }

  private async startOwner(flag: string, args: string[]): Promise<void> {
    const [home, instanceId, replaceFlag, replaceInstanceId] = args
    const replacing = args.length === 4 && replaceFlag === "--replace" && isUuid(replaceInstanceId)
    if ((args.length !== 2 && !replacing) || home?.startsWith("/") !== true || !isUuid(instanceId)) {
      throw new CliError("invalid internal startup arguments", 2)
    }
    const options = { home, instanceId, binPath: this.binPath, ...(replacing ? { replaceInstanceId } : {}) }
    if (flag === InternalFlag.Guardian) await guardian(options)
    else await runDaemonCandidate(options)
  }
}

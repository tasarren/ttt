import { TTT_VERSION, usageError } from "@ttt/core"
import { callerEnv, loadClientSettings } from "@ttt/daemon"
import { saveAntigravityRoute } from "@ttt/harnesses"
import { TMUX_USAGE, Tmux, disabledTmuxCommand, tmuxCommand, tmuxEnabled } from "@ttt/tmux"

import { cancel } from "./commands/cancel.ts"
import { read } from "./commands/inbox.ts"
import { leave } from "./commands/leave.ts"
import { reply, send } from "./commands/send.ts"
import { listTeammates, teammate } from "./commands/teammate.ts"
import { thread } from "./commands/thread.ts"
import { threads } from "./commands/threads.ts"
import { COMMAND_USAGE, verbUsage } from "./commands/usage.ts"
import { whoami } from "./commands/whoami.ts"
import { closeContext, createContext, directory, openApi, withBase } from "./context.ts"
import type { Handler } from "./context.ts"

/** Commands that only read: no receipt changes, so no badge to refresh. */
const READ_ONLY = new Set(["threads", "whoami"])

const COMMANDS: Record<string, Handler> = { send, reply, cancel, read, thread, threads, whoami, teammate, leave }

const USAGE = `ttt — durable, batched messaging between teammates of one session

agents:
  ttt join [SESSION] [--name NAME] [--replace]  bind this chat (claude|codex|opencode|antigravity|shell) to a teammate
  ttt leave [--handoff PATH]                    end this chat's and pane's binding; the next join prints PATH
  ttt whoami                                    your session, name, window and pane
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
  ttt read --gui                                stamp this pane as a GUI seat; no pastes land here
  ttt cancel MESSAGE_ID...                      retract your unread messages
  ttt threads [--session S] [--state open|closed|stale] [--with NAME] [--op NAME] [--max N] [--json]

sessions:
  ttt session create [--name NAME] [--tmux [--layout L] [--profile P] [--cwd DIR]]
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

export async function main(argv: string[], binPath: string): Promise<void> {
  const [first, ...rest] = argv
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    process.stdout.write(`${rest[0] === "admin" ? ADMIN_USAGE : USAGE}\n`)
    return
  }
  if (first === "--version") {
    process.stdout.write(`${TTT_VERSION}\n`)
    return
  }

  const localUsage = COMMAND_USAGE[first]
  if (localUsage !== undefined && (rest[0] === "--help" || rest[0] === "-h")) {
    process.stdout.write(`${localUsage}\n`)
    return
  }

  // Optional tmux module: auto-detects tmux on PATH or respects tmux.enabled config.
  if (first === "tmux") {
    const isHelp = rest.length === 0 || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help" || rest.includes("--help") || rest.includes("-h")
    if (isHelp) {
      await tmuxCommand.run(rest, {
        settings: { ...callerEnv(), readMax: 10, staleMinutes: 15, wait: { seconds: 120, maxSeconds: 300, maxIdle: 5 }, capture: { lines: 40, maxLines: 500 }, tmux: { enabled: "auto", badges: true, inputSettleMs: 800, postPasteMs: 500, enterPresses: 3, postSendMs: 300 }, harnesses: { declared: {}, source: "shipped" }, wake: { enabled: true, warnSeconds: 300 } },
        snapshot: null, binPath, session: "", senderName: "", windowName: "", senderPane: "",
        actor: null, claim: null, claimed: false, client: null, records: null,
        bus: new (await import("@ttt/events")).EventBus(), stdout: process.stdout, stderr: process.stderr, stdin: process.stdin,
      })
      return
    }
    const env = callerEnv()
    const client = await loadClientSettings(env, binPath)
    const active = await tmuxEnabled(client.settings, env)
    await withBase(client, new Tmux(client.settings.tmux), binPath, async(ctx) => {
      if (!active) {
        await disabledTmuxCommand.run(rest, ctx)
        return
      }
      if (["layout", "record", "save", "restore"].includes(rest[0] ?? "")) {
        await openApi(ctx)
      } else {
        await openApi(ctx).catch(() => undefined)
      }
      await tmuxCommand.run(rest, ctx)
    })
    return
  }

  if (first === "teammate" && (rest.includes("--help") || rest.includes("-h"))) {
    process.stdout.write(`${verbUsage(COMMAND_USAGE["teammate"] ?? "", rest[0])}\n`)
    return
  }
  if (first === "teammate" && rest[0] === "list") {
    await listTeammates(rest.slice(1), binPath)
    return
  }

  const handler = COMMANDS[first]
  if (handler === undefined) throw usageError(`unknown command: ${first}`)
  const ctx = await createContext(binPath)
  try {
    await saveAntigravityRoute(ctx.settings)
    await handler(rest, ctx)
    const mutating = !READ_ONLY.has(first)
    const dir = mutating && ctx.session !== "" ? await directory(ctx, true).catch(() => undefined) : undefined
    ctx.bus.emit("cli.command.finished", {
      command: first,
      argv: rest,
      mutating,
      session: ctx.session,
      ...(dir === undefined ? {} : { directory: dir }),
    })
    await ctx.bus.flush()
  } finally {
    await closeContext(ctx)
  }
}

import { saveAntigravityRoute } from "./antigravity-route.ts"
import { syncBadges } from "./badges.ts"
import { usageError } from "./cli-error.ts"
import { cancel } from "./commands/cancel.ts"
import { ack, read, thread } from "./commands/inbox.ts"
import { leave } from "./commands/leave.ts"
import { migrate } from "./commands/migrate.ts"
import { reply, send } from "./commands/send.ts"
import { listTeammates, teammate } from "./commands/teammate.ts"
import { threads } from "./commands/threads.ts"
import { TMUX_USAGE, runTmuxVerb } from "./commands/tmux/index.ts"
import { whoami } from "./commands/whoami.ts"
import { createContext, closeContext } from "./context.ts"
import type { Handler } from "./context.ts"
import { COMMAND_USAGE, verbUsage } from "./commands/usage.ts"
import { TTT_VERSION } from "./version.ts"

/** Commands that only read: no receipt changes, so no badge to refresh. */
const READ_ONLY = new Set(["thread", "threads", "whoami"])

const COMMANDS: Record<string, Handler> = { send, reply, ack, cancel, read, thread, threads, whoami, teammate, leave }

const USAGE = `ttt — durable, batched messaging between teammates of one session

agents:
  ttt join [SESSION] [--name NAME] [--replace]  bind this chat (claude|codex|opencode|antigravity|shell) to a teammate
  ttt leave [--handoff PATH]                    end this chat's and pane's binding; the next join prints PATH
  ttt whoami                                    your session, name, window and pane
  ttt teammate rename NEWNAME                   rename yourself; ID and mail stay
  ttt teammate list [--session S | --all] [--offline] [--json]   seated teammates (--offline: all names)
  ttt send TARGET... [options] -- 'MESSAGE'     ttt send --all [options] -- 'MESSAGE'
  ttt send TARGET [options] --file PATH         (or pipe the body on stdin)
  ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]   desktop notice for the owner
  ttt reply MESSAGE_ID [--to sender|receiver|both|thread] [--reopen] [options] -- 'MESSAGE'
  ttt read [--max COUNT] [--peek] [--latest] [--headers-only]
  ttt read --count                              unread count, plus sender warnings
  ttt read --wait [--timeout SECONDS]           block until mail arrives, then print it
  ttt read --gui                                stamp this pane as a GUI seat; no pastes land here
  ttt ack MESSAGE_ID ['NOTE']                   ttt ack --all [-- 'NOTE']
  ttt cancel MESSAGE_ID... | ttt cancel --replace KEY
  ttt thread MESSAGE_ID [--headers-only|--full] newest message with receipts (--full: all)
  ttt thread MESSAGE_ID --title TEXT | --close | --reopen
  ttt threads [--session S] [--state open|closed|stale] [--with NAME] [--op NAME] [--max N] [--json]

sessions:
  ttt session create [--name NAME] [--tmux [--layout L] [--profile P] [--cwd DIR]]
  ttt session rename [OLD] NEW                  ttt session list

tmux:
${TMUX_USAGE}

message options:
  --no-reply      the recipient does not need to reply
  --urgent        notify the target now; read the full message with ttt read
  --replace KEY   supersede your older unread messages that carry the same KEY
  --subject TEXT  thread subject, set once on the root message (not on replies)
  --ttl SECONDS   unread receipts lapse to superseded after SECONDS (1..2592000)
  --file PATH     read the message body from PATH
  --wait          block until the recipient replies (or acks) in this thread, then print the reply
  --timeout SEC   how long --wait blocks (default settings.wait.seconds, max settings.wait.maxSeconds)

Shell-quote bodies, ACK notes, and subjects. -- ends options, not shell parsing.
Normal messages are queued; a target gets one notification per burst and reads the batch with "ttt read".
ACK is for messages that need no reply. Cancel retracts your message from recipients who had not read it.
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

  // Local help for one command: first argument only, so `--` data and option values stay data.
  const localUsage = COMMAND_USAGE[first]
  if (localUsage !== undefined && (rest[0] === "--help" || rest[0] === "-h")) {
    process.stdout.write(`${localUsage}\n`)
    return
  }

  if (first === "migrate") { await migrate(rest); return }
  // tmux verbs have their own composition root: no board or sender, works outside tmux.
  if (first === "tmux") { await runTmuxVerb(rest, binPath); return }

  if (first === "teammate" && (rest.includes("--help") || rest.includes("-h"))) {
    process.stdout.write(`${verbUsage(COMMAND_USAGE["teammate"] ?? "", rest[0])}\n`)
    return
  }
  if (first === "teammate" && rest[0] === "list") { await listTeammates(rest.slice(1), binPath); return }
  const handler = COMMANDS[first]
  if (handler === undefined) throw usageError(`unknown command: ${first}`)
  const ctx = await createContext(binPath)
  try {
    await saveAntigravityRoute(ctx.settings)
    await handler(rest, ctx)
    if (!READ_ONLY.has(first)) await syncBadges(ctx)
  } finally {
    closeContext(ctx)
  }
}

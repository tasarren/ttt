import { syncBadges } from "./badges.ts"
import { usageError } from "./cli-error.ts"
import { cancel } from "./commands/cancel.ts"
import { capture } from "./commands/capture.ts"
import { ack, inbox, read, status, thread } from "./commands/inbox.ts"
import { migrate } from "./commands/migrate.ts"
import { panes } from "./commands/panes.ts"
import { broadcast, reply, send } from "./commands/send.ts"
import { TMUX_USAGE, runTmuxVerb } from "./commands/tmux/index.ts"
import { CREATE_USAGE, create } from "./commands/tmux/lifecycle.ts"
import { windows } from "./commands/windows.ts"
import { whoami } from "./commands/whoami.ts"
import { createContext, closeContext } from "./context.ts"
import type { GlobalOverrides, Handler } from "./context.ts"
import { createTmuxContext } from "./tmux-context.ts"

/** Commands that only read: no receipt changes, so no badge to refresh. */
const READ_ONLY = new Set(["inbox", "status", "thread", "capture", "windows", "panes", "whoami", "migrate"])

const COMMANDS: Record<string, Handler> = {
  send,
  reply,
  ack,
  cancel,
  broadcast,
  read,
  inbox,
  status,
  thread,
  capture,
  windows,
  panes,
  whoami,
  migrate,
}

export const USAGE = `ttt — durable, batched messaging between windows of the current tmux session

Identity is automatic inside tmux. Omit global --session and --from; whoami is diagnostic.

common tasks:
  ttt create --window REVIEWER --shell          new teammate shell (also the default)
  ttt create --window CODER --harness           new teammate using the default harness
  ttt create --pane TESTER                      new teammate shell in your window
  ttt send REVIEWER -- 'Please review this.'
  ttt create --help                            creation options and examples

usage:
  ttt send TARGET [options] -- 'MESSAGE'        ttt TARGET -- 'MESSAGE' (shorthand)
  ttt send TARGET [options] --file PATH         (or pipe the body on stdin)
  ttt reply MESSAGE_ID [--to sender|receiver|both|thread] [options] -- 'MESSAGE'
  ttt broadcast TARGET... [options] -- 'MESSAGE'  ttt broadcast --all [options] -- 'MESSAGE'
  ttt ack MESSAGE_ID ['NOTE']                   ttt ack --all [-- 'NOTE']
  ttt cancel MESSAGE_ID... | ttt cancel --replace KEY

  ttt read [--max COUNT] [--peek] [--latest] [--headers-only]
  ttt read --wait [--timeout SECONDS]           block until mail arrives, then print it
  ttt read --gui                                stamp this pane as a GUI seat; no pastes land here
  ttt inbox [--count]                           ttt inbox --detail [--max COUNT] [--from NAME]
  ttt status MESSAGE_ID
  ttt thread MESSAGE_ID [--headers-only]
  ttt capture TARGET [--lines COUNT] [--raw] [--grep PATTERN] [--around PATTERN] [--context COUNT]
  ttt windows                                   one line per window (its main agent)
  ttt panes [--window NAME] [--json]            the panes of one window: index, %id, agent, what runs
  ttt whoami
  ttt migrate [--dry-run] [--all]
  ttt daemon start|status|stop|restart           shared SQLite owner lifecycle
  ttt --daemon                                  run the owner in the foreground
  ttt config show|validate                       read-only local configuration diagnostics
  ttt recover list|show|retry                    inspect or retry exact saved requests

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
Example: ttt ack --all -- 'FOO BAR; BIZ'. Use --file for complex message bodies.

Normal messages are queued. A target gets one notification per burst and reads the batch with
"ttt read". A recipient blocked in --wait gets no paste at all: the wait returns the mail itself.
A pane stamped with "ttt read --gui" seats a GUI app that has no reader on its console; notification
pastes are suppressed there and mail waits unread until a background "ttt read" picks it up. ACK is board state only; it sends nothing, and an ACK note on a message that expected a reply warns you to use "ttt reply" instead. Cancel retracts a message you sent from recipients who had not read it; the same --replace KEY you sent with retracts every pending one. Settings: ~/.ttt/config.jsonc
Shorthand "ttt TARGET -- MESSAGE" sends; a window named like a command (send, read, inbox,
status, thread, capture, cancel, broadcast, reply, windows, whoami, migrate, create, tmux, config) needs the explicit "ttt send" form.
Identity is automatic inside tmux (PID ancestry, then TMUX_PANE) and never uses the active window.
Outside tmux, or to act as a known teammate deliberately, pass --as SESSION:TEAMMATE. It selects
an existing teammate and never registers one.
For create/tmux, --session alone selects a session outside tmux.
"ttt inbox --from NAME" filters senders; it does not override your identity.
Capture output is cleaned of TUI chrome (borders, spinners) unless --raw is passed.`


export async function main(argv: string[], binPath: string): Promise<void> {
  const { overrides, rest } = parseGlobals(argv)
  const first = rest[0]
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    process.stdout.write(`${USAGE}\n`)
    return
  }

  if (first === "create") {
    if (overrides.as !== undefined) throw usageError("--as does not apply to ttt create")
    const args = rest.slice(1)
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      process.stdout.write(`${CREATE_USAGE}\n`)
      return
    }
    await create(args, await createTmuxContext(overrides.session, binPath))
    return
  }

  // Creation and tmux verbs share a composition root: no board or sender, works outside tmux.
  if (first === "tmux") {
    if (overrides.as !== undefined) throw usageError("--as does not apply to ttt tmux commands")
    await runTmuxVerb(rest.slice(1), overrides.session, binPath)
    return
  }

  // Shorthand `ttt TARGET -- MESSAGE` means `send`.
  const [command, args] = first in COMMANDS ? [first, rest.slice(1)] : ["send", rest]
  const ctx = await createContext({ ...(overrides.as === undefined ? {} : { as: overrides.as }) }, binPath)
  try {
    await COMMANDS[command]!(args, ctx)
    if (!READ_ONLY.has(command)) await syncBadges(ctx)
  } finally {
    closeContext(ctx)
  }
}

interface Globals extends GlobalOverrides {
  /** Legacy local target option for create/tmux only; never an acting identity. */
  session?: string
}

function parseGlobals(argv: string[]): { overrides: Globals; rest: string[] } {
  const overrides: Globals = {}
  let index = 0
  while (index < argv.length) {
    const flag = argv[index]
    if (flag !== "--as" && flag !== "--session" && flag !== "--from") break
    const value = argv[index + 1]
    if (value === undefined) throw usageError(`${flag} needs a value`)
    if (flag === "--from") throw usageError("global --from was removed; use --as SESSION:TEAMMATE")
    if (flag === "--as") {
      if (overrides.as !== undefined) throw usageError("--as may be given once")
      overrides.as = value
    } else {
      const next = argv[index + 2]
      if (next !== "tmux" && next !== "create") throw usageError("--session is a local target option for ttt tmux/create; use --as SESSION:TEAMMATE for an acting identity")
      overrides.session = value
    }
    index += 2
  }
  return { overrides, rest: argv.slice(index) }
}

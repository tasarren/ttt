/** One local usage line per root command. Help never loads settings, starts the daemon or touches tmux. */
export const COMMAND_USAGE: Readonly<Record<string, string>> = {
  send: "usage: ttt send TARGET... [options] -- MESSAGE\n       ttt send --all [options] -- MESSAGE\n       ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]",
  reply: "usage: ttt reply MESSAGE_ID [--to sender|receiver|both|thread] [--reopen] [options] -- MESSAGE",
  ack: "usage: ttt ack MESSAGE_ID ['NOTE']\n       ttt ack --all [-- 'NOTE']",
  cancel: "usage: ttt cancel MESSAGE_ID...\n       ttt cancel --replace KEY",
  read: "usage: ttt read [--max COUNT] [--peek] [--latest] [--headers-only]\n       ttt read --count\n       ttt read --wait [--timeout SECONDS]\n       ttt read --gui",
  thread: "usage: ttt thread MESSAGE_ID [--headers-only]\n       ttt thread MESSAGE_ID --title TEXT | --close | --reopen",
  threads: "usage: ttt threads [--session S] [--state open|closed|stale] [--with NAME] [--op NAME] [--max N] [--json]",
  whoami: "usage: ttt whoami",
  leave: "usage: ttt leave [--handoff PATH]",
  teammate: "usage: ttt teammate list [--session S | --all] [--offline] [--json]\n       ttt teammate rename NEWNAME",
  migrate: "usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]",
}

/** The usage lines of one VERB (`ttt session create --help`); all lines when VERB has none. */
export function verbUsage(usage: string, verb: string | undefined): string {
  const lines = usage.split("\n").map((line) => line.replace(/^(?:usage:| {6}) /, ""))
  const mine = lines.filter((line) => line.split(" ")[2] === verb)
  return (mine.length > 0 ? mine : lines).map((line, at) => `${at === 0 ? "usage:" : "      "} ${line}`).join("\n")
}

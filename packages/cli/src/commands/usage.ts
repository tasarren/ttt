/** One local usage line per root command. Help never loads settings, starts the daemon or touches tmux. */
export const COMMAND_USAGE: Readonly<Record<string, string>> = {
  send: "usage: ttt send TARGET [options] -- MESSAGE",
  reply: "usage: ttt reply MESSAGE_ID [--to sender|receiver|both|thread] [--reopen] [options] -- MESSAGE",
  broadcast: "usage: ttt broadcast TARGET... [options] -- MESSAGE\n       ttt broadcast --all [options] -- MESSAGE",
  ack: "usage: ttt ack MESSAGE_ID ['NOTE']\n       ttt ack --all [-- 'NOTE']",
  cancel: "usage: ttt cancel MESSAGE_ID...\n       ttt cancel --replace KEY",
  read: "usage: ttt read [--max COUNT] [--peek] [--latest] [--headers-only]\n       ttt read --wait [--timeout SECONDS]\n       ttt read --gui",
  inbox: "usage: ttt inbox [--count]\n       ttt inbox --detail [--max COUNT] [--from NAME]",
  status: "usage: ttt status MESSAGE_ID",
  thread: "usage: ttt thread MESSAGE_ID [--headers-only]\n       ttt thread MESSAGE_ID --title TEXT | --close | --reopen",
  threads: "usage: ttt threads [--session S] [--state open|closed|stale] [--with NAME] [--op NAME] [--max N] [--json]",
  whoami: "usage: ttt whoami\n       ttt whoami --rename NEWNAME",
  rename: "usage: ttt rename NEWNAME",
  migrate: "usage: ttt migrate [--dry-run] [--force] [--cleanup] [--backup]",
}

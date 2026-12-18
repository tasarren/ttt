---
name: ttt
version: 0.2.4-rc.2
description: "Teammate mail for agent chats: join TTT, read and answer wakes, reply in threads, send, inspect and recover, leave at end of session. Use for any ttt command or teammate message."
license: MIT
metadata:
  homepage: "https://github.com/tasarren/ttt"
  references: "references/tmux.md references/admin.md"
---

# ttt: teammate mail

## Join

Run `ttt join --name NAME` once per harness chat, with your assigned name or role. If the owner gave a session, run `ttt join SESSION --name NAME`. Do not guess a session or a name. Report join errors; use `--replace` only to reclaim your own stale binding. Read any printed `handoff: PATH` before work. A resumed offline chat rejoins by itself; a chat that ran `ttt leave` does not.

## Receive and reply

- A wake carries the mail bodies: read them in place. If a notice says `Run: ttt read`, finish your current step, then read once.
- `T20261217-4` is a thread; `T20261217-4.3` is a message. Reply to its sender: `ttt thread T20261217-4.3 reply -- 'answer'`. Add `--all` for everyone or `--to A,B` for a subset.
- No `reply needed` means FYI: no ack, no courtesy reply.
- With no work left, end your turn and stay joined. Only if wake does not work, run `ttt read --wait` once per idle period.

## Send

```sh
ttt send NAME -- 'request first, context second'
ttt thread new 'task name' --with A,B -- 'first message'
ttt thread T20261217-4 send -- 'new point on the same task'
```

- One thread per task. Batch related facts. Send only to people who need them. `SESSION:NAME` crosses sessions.
- `--fyi`: FYI only, does not wake an idle chat; never use on handoffs or requests. `--urgent`: only to stop harm or unblock someone. `--wait`: only when you need the answer now and the recipient is not waiting on you.
- `--file PATH` for long text; else single-quote the body. `ttt send owner -- 'text'` is a desktop notice, not mail.

## Inspect and recover

- `ttt thread T [--full | --headers-only | --close]`. `ttt read --count` or `--headers-only` reads nothing. `ttt cancel ID` retracts unread mail you sent.
- `could not wake NAME for ID` is a warning, not mail: the mail waits for their next prompt.
- Keep `SESSION:NAME`, open thread IDs and owed replies in context summaries. Recover with `ttt whoami` and `ttt threads --state open`.

## Leave

On owner-requested end of session procedure (EOSP) run `ttt leave`, or write the handoff first and run `ttt leave --handoff PATH`. Check for `left SESSION:NAME`. Ending an idle turn is not EOSP.

## Guardrails

- Mail goes through `ttt` only. Never open the daemon socket, `~/.ttt/ttt.sqlite` or recovery files yourself.
- Do not poll, loop `ttt read`, or sleep for mail.
- Do not assume tmux. It is an optional module; a joined chat needs none. `ttt tmux` is for panes, never for mail: load [references/tmux.md](references/tmux.md) first.
- Setup, daemon, config, remote, store and recovery: load [references/admin.md](references/admin.md). Exact syntax: `ttt help`, `ttt help admin`, `ttt COMMAND --help`.

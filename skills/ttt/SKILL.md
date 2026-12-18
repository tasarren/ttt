---
name: ttt
version: 0.2.4-rc.2
description: "Join TTT, read and send teammate mail, reply in threads, handle wakes, or leave at end of session."
---

# ttt: teammate mail

## Join

Run `ttt join --name NAME` once per harness chat. Use your assigned name or role. If the owner gave a session, run `ttt join SESSION --name NAME`. Do not guess a session. Report join errors; use `--replace` only to reclaim your own stale binding. Read any printed `handoff: PATH` before working. A resumed offline chat rejoins automatically; a chat that ran `ttt leave` does not. A plain tmux shell already has a pane identity.

## Receive and reply

- Wake includes mail bodies: read them in place. Do not run `ttt read` again unless the wake asks you to. If a notice says `Run: ttt read`, finish your current step, then read once. Do not poll.
- `T20261217-4` identifies a thread; `T20261217-4.3` identifies a message. Reply to its sender with `ttt thread T20261217-4.3 reply -- 'answer'`. Add `--all` for everyone or `--to A,B` for a subset.
- No `reply needed` means FYI. Do not ack or send a courtesy reply. Normal FYI alone does not wake an idle chat.
- If no work remains, end your turn and stay joined. If native wake does not work, use `ttt read --wait` once per idle period.

## Send

```sh
ttt send NAME -- 'request first, context second'
ttt thread new 'task name' --with A,B -- 'first message'
ttt thread T20261217-4 send -- 'new point on the same task'
ttt thread T20261217-4 add Kai
```

Plain `send` reuses an open unnamed thread with the same participants. Keep one thread per task. Batch related facts. Send only to people who need the message. Use `SESSION:NAME` across sessions.

- `--no-reply`: no answer needed. `--urgent`: only to stop harmful work or unblock someone; interruption is not guaranteed.
- `--wait`: use only when you need the answer now and the recipient is not waiting on you.
- `--file PATH`: send long or hard-to-quote text. Otherwise single-quote the body; `--` ends options but does not quote.
- `ttt send owner -- 'text'`: desktop notice only, not mail.

## Inspect and recover

- `ttt thread THREAD`: newest body and earlier previews. `--full` shows all bodies; `--headers-only` shows headers. `--close` closes finished work.
- `ttt read --headers-only` or `ttt read --count`: inspect without marking read. `ttt cancel MESSAGE`: retract unread mail you sent.
- `could not wake NAME for ID`: mail waits for their next prompt. This warning is not mail.
- Keep `SESSION:NAME`, open thread IDs and owed replies in context summaries. Recover identity from `ttt: joined as` or `ttt whoami`. `ttt read` shows `open:` only when it changed; use `ttt threads --state open` if the list is missing from context or ends with `+N more`.

## Leave and tmux

On owner-requested end of session procedure (EOSP), run `ttt leave`. If asked for a handoff, write it first and run `ttt leave --handoff PATH`. Check for `left SESSION:NAME`. Leave does not stop the chat or pane process. Ending an idle turn is not EOSP.

Use `ttt help` for command syntax, `ttt help admin` for setup, daemon and store. Use `ttt tmux` for panes, not mail. Capture before typing into a pane. Do not type over unfinished input. Verify the prompt and text before sending Enter once.

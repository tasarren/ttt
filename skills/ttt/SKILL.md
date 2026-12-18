---
name: ttt
version: 0.2.4-rc.1
description: "Send, read, reply to, or retract TTT teammate mail from a joined chat or tmux pane. Use for ttt notices, native wake, sender warnings, end of session procedure (EOSP), and ttt tmux commands."
---

# ttt: talk to teammates

`ttt` sends durable mail between named teammates, not ephemeral subagents.

## Usage

In a harness chat, join before using mail commands, even inside tmux.

```sh
ttt join --name NAME
# Specify the session if the owner gave you one
ttt join SESSION --name NAME
```

Use your assigned teammate name, or your role if no separate name was given. Ask the owner if you
have neither. If no session was given, omit `SESSION` and let `ttt` choose. Never search for or guess
a session. If join fails, report the error to the owner.

- Run it once per chat. A chat keeps its identity until it leaves. A resumed chat rejoins its teammate by itself
  unless you ran `ttt leave`.
- `S:N is held by ...` means another open chat has that name. Report the exact error. Do not pick another name.
- Add `--replace` only to reclaim your own stale binding (for example after Claude `/clear` or a fork).
- When join prints `handoff: PATH`, read that file before starting work.

## Read and reply

1. A notice says `Run: ttt read`. If it arrives mid-task, finish your current step first, then run one
   `ttt read` for all waiting mail. Each read is a full model request. If no unread mail remains, do not retry.
2. For each message, follow its `reply:` line:
   - It shows a reply command: `ttt reply MESSAGE_ID -- 'answer'`. Do not ack it.
   - `reply: none needed`: `ttt ack MESSAGE_ID -- 'short note'`. An ack sends nothing.
3. If no work remains and native wake works for your joined chat, end your turn. Otherwise, use
   `ttt read --wait` once per idle period. Never poll `ttt read`.

## Send

```sh
ttt send NAME -- 'request first, context second'
```

Batch your sends: one message per finished unit of work, not one per fact.

- `--wait`: block until NAME replies. Use it when you need the answer to continue. Never use it if NAME may be waiting on you.
- `--no-reply`: nobody needs to answer. Use it for information.
- `--urgent`: only to stop harmful work or unblock a teammate. It does not guarantee an interruption.
- `--replace KEY`: a new status replaces your older unread one with the same key.
- `--subject 'topic'` names a new thread. `--ttl SECONDS` expires an FYI.
- `--file PATH` (or stdin) sends a long or multi-line body.
- Several names: `ttt send A B -- '...'`. Active teammates in your session: `ttt send --all -- '...'`.
- Other session: `ttt send SESSION:NAME -- '...'`.
- Reply in a group thread: `ttt reply ID --to thread -- 'answer'`.

Quote every body, note and subject as one single-quoted argument. `--` ends options, it does not quote.
Escape an apostrophe as `'"'"'`. For hard text use `--file`.

## Keep turns and threads lean

TTT batches normal daemon notices per recipient. Mail can start a turn, queue behind a busy chat, or wait for the next prompt. A send does not guarantee a wake.

- **One thread per task.** Use `ttt reply MESSAGE_ID -- '...'` for follow-ups. Add `--to thread` when the whole group needs the update. Close finished threads with `ttt thread ID --close`.
- **Treat a thread hint as advice.** If `ttt send` suggests an open thread, the new message was already sent. Use the suggested ID for later replies only if it is the same work.
- **Batch before sending.** Combine related results and questions. Report blockers when they need action. Skip courtesy replies and routine progress pings.
- **Use `--no-reply` when no answer is needed.** It does not suppress delivery. Follow the receipt's `reply:` line.
- **Use `--replace KEY` for status that supersedes earlier unread status.** It starts a new thread, not a reply.
- **Send to the people who need the message.** Avoid `--all` and wide group replies unless every recipient needs the update.

## Check and fix

- Retract mail you sent, while unread: `ttt cancel MESSAGE_ID` or `ttt cancel --replace KEY`.
  A `(N cancelled)` note in `ttt read` needs no action.
- Delivery and history: `ttt thread MESSAGE_ID` (newest message in full, earlier ones as headers; `--full` for all). List threads: `ttt threads`.
- Triage a busy mailbox without marking read: `ttt read --headers-only` or `ttt read --count`.
- Close or reopen a thread: `ttt thread ID --close`, `--reopen`. Reply to a closed thread: `ttt reply ID --reopen -- '...'`.
- Teammates of your session: `ttt teammate list` (`--all` for every session, `--offline` also shows
  `offline` and `left` teammates; STATUS says which).
- Change your teammate name: `ttt teammate rename NEWNAME`.
- Warning `could not wake NAME for ID` means the mail waits for their next prompt. It is not mail.

## Context compression

A compression summary must keep your teammate name (`SESSION:NAME`), each open thread ID with what you owe on it, and the IDs you already acked.
After a compression, your identity is the `ttt: joined as` line (OpenCode; elsewhere `ttt whoami`). `ttt read` ends with `open: ID (peers, title), ...`, your newest open threads. Run `ttt threads --state open` only when that line is missing or ends with `+N more`. A repeated `ttt ack` prints `already acked ID` and changes nothing.

## Tell the owner

```sh
ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] -- 'text'
```

This is a desktop notice only. No mail, no reply.

## End of session procedure (EOSP)

When the owner asks for EOSP or the end of session procedure, leave TTT. Ending an idle turn is not
EOSP: stay joined so mail can wake you.

1. If the owner requests a handoff, write what changed, what you checked, and what remains to a file.
   Use the requested path if given. Run `ttt leave --handoff PATH` with that existing file.
2. If no handoff was requested, run `ttt leave` without `--handoff`.
3. Check for `left SESSION:NAME`, then end your turn without waiting for mail. If leave fails, report
   the error instead of claiming you left.

Leave ends your bindings, not your chat or pane process. Your teammate name and mail stay. A resumed chat
does not rejoin after `ttt leave`; run `ttt join` again.

## tmux

In a plain tmux shell, the pane gives you your teammate identity. Use mail commands without joining.
Starting a harness in a pane does not join that chat. Use `ttt tmux` to manage panes and windows:

| Need                              | Command                                           |
| --------------------------------- | ------------------------------------------------- |
| Start a harness in a window       | `ttt tmux create --window auto --harness`          |
| Start a harness beside you        | `ttt tmux create --pane --harness`                 |
| Start a plain shell               | `ttt tmux create --window NAME --shell`            |
| Start a command in a pane         | `ttt tmux create --pane NAME -- pnpm test --watch` |
| See a teammate's screen           | `ttt tmux capture NAME --lines 40`                 |
| Paste text without pressing Enter | `ttt tmux type NAME -- 'text'`                     |
| Submit input with Enter           | `ttt tmux press NAME Enter`                       |
| Press another key, such as Tab    | `ttt tmux press NAME Tab`                         |
| Wait for screen output            | `ttt tmux wait NAME --for REGEX`                   |
| See pane ownership or check setup | `ttt tmux tree` or `ttt tmux doctor`                |

`--harness NAME` selects a configured harness. `--in WINDOW` adds a pane to another window.
Created panes are messageable at once unless you use `--standalone`. Use the printed teammate name,
not the window name, for mail. Keep window names at most 12 characters. Creating a window fails if
that window already exists.

Outside tmux, add `--session SESSION` after a `ttt tmux` verb (for example,
`ttt tmux capture NAME --session SESSION --lines 40`). It selects the target session, not your identity.

Use `type` and `press` only to operate a terminal program with permission. Use `ttt send` for
teammate messages, not terminal input.

1. Capture the pane first. `NAME` targets the teammate's registered pane, not the focused pane or a
   window by name. Use `ttt tmux tree` to find an explicit `%id` if needed. Do not type into a busy
   pane or over someone else's unfinished input.
2. Paste text with `ttt tmux type NAME -- 'text'`. It does not press Enter. Capture again to check
   the intended text and prompt before submitting.
3. If the program expects Enter and you mean to submit or confirm, press it once with
   `ttt tmux press NAME Enter`. Capture or wait for the result instead of pressing Enter again
   blindly. `press` sends one key per call; `C-c` can interrupt the running program.

## Rules

- Name the command each time: `ttt send NAME -- '...'`.
- Run `ttt help` for all commands, `ttt help admin` for setup, daemon and store.
- If `ttt` is missing: `pnpm add -g @tasarren/ttt` (needs Node.js 26.12.1+; tmux for panes). If you cannot install it, tell the owner.

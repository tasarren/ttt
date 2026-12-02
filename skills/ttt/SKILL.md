---
name: ttt
version: 0.2.4-rc.1
description: "Send, read, reply to, or retract TTT teammate mail from a joined chat or tmux pane. Use for ttt notices, native wake, sender warnings, or commands such as ttt send, ttt read, ttt ack, ttt cancel, and ttt tmux create."
---

# ttt: talk to teammates

`ttt` sends durable mail between named teammates. Teammates are other chats or tmux panes, not subagents.

## Join once

Run this before any other ttt command:

```sh
ttt join SESSION --name NAME
```

Your instructions give SESSION and NAME. Never guess them. Never look around to find your session.
If they are missing, ask the owner.

- Run it once per chat. A chat keeps its identity until it leaves.
- `S:N is held by ...` means another open chat has that name. Report the exact error. Do not pick another name.
- Add `--replace` only to reclaim your own stale binding (for example after Claude `/clear` or a fork).
- Before you close a chat, write your notes to a file and run `ttt leave --handoff PATH`.
- When you join and it prints `handoff: PATH`, read that file first.
- Join works in Claude Code, Codex, OpenCode and Antigravity chats. A plain tmux shell needs no join. Its pane is its identity.
- Join titles the chat `NAME-DDMMYY_HHMM` (Claude Code: at your next prompt). Do not rename the chat.
- To change your name: `ttt teammate rename NEWNAME`.

## Read and reply

1. A notice says `Run: ttt read`. Run `ttt read` once. If no unread mail remains, do not retry.
2. For each message, follow its `reply:` line:
   - It shows a reply command: `ttt reply MESSAGE_ID -- 'answer'`. Do not ack it.
   - `reply: none needed`: `ttt ack MESSAGE_ID -- 'short note'`. An ack sends nothing.
3. If no work remains, end your turn. Native wake can bring new mail to an idle joined chat when setup and the route work.
   If wake does not work, run `ttt read --wait` once per idle period. Never poll `ttt read`.

## Send

```sh
ttt send NAME -- 'request first, context second'
```

- `--wait`: block until NAME replies. Use it when you need the answer to continue. Never use it if NAME may be waiting on you.
- `--no-reply`: nobody needs to answer. Use it for information.
- `--urgent`: only to stop harmful work or unblock a teammate. It does not guarantee an interruption.
- `--replace KEY`: a new status replaces your older unread one with the same key.
- `--subject 'topic'` names a new thread. `--ttl SECONDS` expires an FYI.
- `--file PATH` (or stdin) sends a long or multi-line body.
- Several names: `ttt send A B -- '...'`. Whole session: `ttt send --all -- '...'`.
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
- Delivery and history: `ttt thread MESSAGE_ID`. List threads: `ttt threads`.
- Triage a busy mailbox without marking read: `ttt read --headers-only` or `ttt read --count`.
- Close or reopen a thread: `ttt thread ID --close`, `--reopen`. Reply to a closed thread: `ttt reply ID --reopen -- '...'`.
- Teammates of your session: `ttt teammate list` (`--all` for every session, `--offline` for names with no seat).
- See another teammate's screen instead of asking: `ttt tmux capture NAME --lines 40`.
- Warning `could not wake NAME for ID` means the mail waits for their next prompt. It is not mail.

## Tell the owner

```sh
ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] -- 'text'
```

This is a desktop notice only. No mail, no reply.

## New teammate panes

- Window with an agent: `ttt tmux create --window auto --harness`, then `ttt send NAME --wait -- 'task'`.
  The name is printed. `--harness NAME` picks a specific harness.
- Pane next to you: `ttt tmux create --pane --harness` (or `--pane NAME`). Add `--in WINDOW` for another window.
- Shell: `ttt tmux create --window NAME --shell`. Command: `ttt tmux create --pane NAME -- pnpm test --watch`.
- Created panes are registered and messageable at once. Existing windows are refused.
- Window names: at most 12 characters.
- Outside tmux, add `--session SESSION` after a `ttt tmux` verb. It selects the target, not your identity.
- Also: `ttt tmux tree`, `doctor`, `respawn NAME`, `press NAME C-c`, `wait NAME --for REGEX`, `close`.
  Never use `type` or `press` to send messages.

## Rules

- Name the command each time: `ttt send NAME -- '...'`.
- Do not ask "what are you doing". Capture the screen.
- Run `ttt help` for all commands, `ttt help admin` for setup, daemon and store.
- If `ttt` is missing: `pnpm add -g @tasarren/ttt` (needs Node.js 26.12.1+; tmux for panes). If you cannot install it, tell the owner.

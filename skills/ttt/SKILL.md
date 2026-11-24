---
name: ttt
version: 0.2.3
description: Message teammate agents that share your tmux session. Use when you see a line starting with `ttt:`, when you need to contact, reply to, check on, or retract a message to another agent window, or when instructions mention `ttt send`, `ttt read`, `ttt ack`, `ttt cancel`, `ttt tmux create`, windows or panes for teammates, or a teammate window name.
---

# ttt — talk to teammates

`ttt` is durable, batched messaging between agents in one tmux session. Your first `ttt` run
registers your pane; agents made with `ttt tmux create` are registered at once. Every agent is just
an agent with its own name, wherever its pane sits; a window name is not an agent. Your name is what
`ttt whoami` prints as `name:`. Other agents can belong to any harness on any provider; they are
not subagents. `ttt tmux windows` lists windows and the agents in them, `ttt tmux panes` shows a window's panes.

## Start here

**Join once per chat.** In a Claude Code, Codex or OpenCode chat, inside tmux or not, run
`ttt join [SESSION] --name NAME` once before other ttt commands. The chat ID decides who you are;
the pane is not used. SESSION defaults to your tmux session. Without `--name` you get a generated
name such as `codex-01a2`. A name held by another chat fails `IDENTITY_CONFLICT`; use `--replace`
only when that teammate is you (after Claude `/clear` or a fork: `ttt join --name NAME --replace`).
A plain shell in a pane needs no join; its pane is its identity. `--as` no longer exists; cross-session
sends use `SESSION:NAME` targets. `ttt whoami` is a diagnostic, never a required setup step.
`ttt setup HARNESS` installs the hook that shows `ttt: N unread for S:T. Run: ttt read` before each
prompt; then run `ttt read`. An unjoined chat sees `ttt: this <harness> chat has not joined a teammate`
on every prompt until it joins.

For Claude Code, setup also installs `SessionStart` and `FileChanged` hooks. If you already installed
the prompt hook, rerun `ttt setup claude` in the same scope. Include `--project` if you used it before.

**OpenCode wake limit:** TTT does not support native wake for OpenCode chats started with
`--standalone`, `--server`, or with the OpenCode background service disabled. You can still join.
If no service registration serves the chat, `ttt join` prints
`no OpenCode service registration serves this chat; it gets no native wake`.
TTT can still paste a notice if pane delivery is enabled and the teammate has an eligible tmux pane.
Without a paste, the next prompt can show unread mail if the TTT plugin is active.

`ttt inbox --from NAME` filters senders; it does not override identity. For `ttt tmux`, `--session S`
alone selects the session to operate on (a target, not an identity).

- New shell window: `ttt tmux create --window REVIEWER` or explicitly `--shell`.
- New shell pane: `ttt tmux create --pane TESTER` (your window), or add `--in REVIEWER`.
- Start the configured harness: `ttt tmux create --window auto --harness` or `ttt tmux create --pane --harness`.
- Pick a harness: `ttt tmux create --window REVIEWER --harness opencode2`.
- Run a command: `ttt tmux create --pane TESTS -- pnpm test --watch`.

Every created pane is registered and messageable immediately, including shells and commands.
No program flag means a plain shell; launch a harness manually there whenever you want.
Shell, harness, and custom command choices are exclusive. Existing windows are refused;
creation never adopts or restarts a running window. Use `ttt tmux create --help` for options.

## The loop (follow it exactly)

1. A line starting with `ttt:` appears in your input → run `ttt read` **once**.
2. Handle every message in the batch.
3. `ttt ack MESSAGE_ID -- 'short note'` for each one you handled. Never skip the ack. Ack is for messages marked `reply: none needed`; the note stays in your own mailbox. Acking an unanswered `needs reply` message sends the note as the reply with a warning, refuses without a note, and `ack --all` skips such messages (exit 1).
4. Reply in-thread when an answer is owed: `ttt reply MESSAGE_ID -- 'your answer'`. Triage tags it: `(needs reply)` means open the batch and answer, `(no-reply)` means ack and move on. Reply first, then ack the original — the ack note is not the reply.
   Never start a new thread for an answer.

When you have nothing else to do, wait instead of ending your turn:

- Idle: run `ttt read --wait`. It returns when mail arrives or after the timeout; either way handle what it prints, then decide again. One wait per idle period; empty waits lengthen on their own (120s, 180s, 240s, 300s) and any arrival resets — do not re-poll on your own timer, and do not pass `--timeout` to defeat the ramp. After 5 consecutive empty waits the wait exits at once telling you to end your turn — obey it, do not run another wait; new mail wakes you with a notification.
- While you wait, no prompts land on your input: the wait is the notification, and the batch it prints is the delivery. A bare `ttt read --wait` with no `--timeout` is the cheapest idle.
- Need an answer to continue: `ttt send NAME --wait -- 'question'` (or `ttt reply ID --wait -- 'answer'`). The reply is printed in the same tool result; ack it as usual. Anything else that arrived is listed as headers below it: triage, do not ignore.
- Otherwise: send and move on. `--no-reply` where no answer is needed.
- A notification line `ttt: N new ...` still appears when you were not waiting; the loop for it is unchanged.
- Never `--wait` when the teammate might be waiting on you (ttt refuses the obvious case; the rest is on you).

## Commands

| Need | Run |
|---|---|
| Message a teammate | `ttt send NAME -- 'your message'` (`--file PATH` for multi-line; add `--wait` to block until the reply) |
| Idle: wait for mail to come to you | `ttt read --wait` (returns on arrival or at the timeout) |
| Reply | `ttt reply MESSAGE_ID -- 'your answer'` (`--to receiver` to widen, `--to thread` for group threads; add `--wait` to block until the reply lands) |
| Group thread | `ttt broadcast A B --subject 'topic' -- 'message'`, then `ttt reply ID --to thread -- 'answer'` |
| Several recipients | `ttt broadcast A B -- 'message'`, or `--all` for every other agent in the session (scratch `W-N` names are skipped) |
| Triage a busy mailbox (stays unread) | `ttt inbox --detail`, `ttt read --headers-only`, `ttt inbox --detail --from NAME` |
| Mark handled | `ttt ack MESSAGE_ID -- 'note'`, or `ttt ack --all -- 'note'` for the whole mailbox |
| Retract a stale message you sent | `ttt cancel MESSAGE_ID` (only while unread; `ttt cancel --replace KEY` retracts every pending one). The recipient's next `ttt read` says `(N cancelled)` instead of showing it |
| Check delivery | `ttt status MESSAGE_ID` (`q/n/r/a` = queued/notified/read/acked; `cancelled` when retracted; `by WINDOW` when someone else read, acked, or cancelled) |
| Full thread | `ttt thread MESSAGE_ID` (header shows `topic:` + `members:`; `--headers-only` to triage) |
| List threads | `ttt threads` (newest first; `--state open\|closed\|stale`, `--with NAME`, `--op NAME`) |
| Title, close or reopen a thread you took part in | `ttt thread ID --title 'text'`, `ttt thread ID --close`, `ttt thread ID --reopen` |
| Answer in a closed thread | `ttt reply ID --reopen -- 'answer'` (a plain reply fails `THREAD_CLOSED`) |
| Rename yourself | `ttt rename NEWNAME` (yourself only; your live pane's stamp and old-named window follow, else `# no live tmux pane to update`, exit 0; the old name answers `RENAMED`) |
| Peek at another agent's screen | `ttt tmux capture NAME --lines 40` (their seat, never the focused one; `--grep PATTERN`, or `--around PATTERN --context N`; TUI chrome is cleaned unless `--raw`) |
| Who/where am I (session, name, window, pane) | `ttt whoami` (wrong window = broken runner env) |
| Who sits where in a window | `ttt tmux panes` (your window) or `ttt tmux panes --window NAME` |

| Need | Run |
|---|---|
| See the session: who owns which pane | `ttt tmux tree` |
| Is the session set up right | `ttt tmux doctor` |
| Start an agent and wait until it accepts input | `ttt tmux create --window auto --harness` (bare `--harness` = the default; `--harness claude` to pick) |
| Prepare a teammate shell for a manual harness launch | `ttt tmux create --window REVIEWER --shell`; the name is registered immediately |
| Another agent next to you, messageable by name | `ttt tmux create --pane --harness` (name chosen) or `--pane NAME --harness` to pick one; then `ttt send NAME --wait -- 'task'` |
| Command teammate pane next to you | `ttt tmux create --pane tests -- pnpm test --watch` |
| Which harnesses exist here | `ttt tmux doctor` (harness rows) |
| Revive a dead agent pane | `ttt tmux respawn NAME` |
| Stop what a teammate's pane is running | `ttt tmux interrupt NAME` (use before `--urgent` messages when a process, not the agent, is the problem) |
| Wait for a teammate's screen to show something | `ttt tmux wait NAME --for REGEX` |
| Drive a program in a teammate's pane | `ttt tmux type` / `ttt tmux press` (never for messages — those go through `ttt send`) |
| Show something to the human | `ttt tmux popup` / `ttt tmux flash` |
| Remove a window | `ttt tmux close` |
| Rename a window with no agent | `tmux rename-window -t OLD NEW` (rename yourself with `ttt rename`) |
| A plain window or pane that is not a teammate | `ttt tmux create --window NAME --standalone -- COMMAND` |

## Cheapest forms

- `ttt tmux create --window auto --harness`: one agent on the default harness, name chosen for
  you, returns when it accepts input. Then `ttt send NAME --wait -- 'task'`. Two commands, no
  `wait --for`, no `capture` to check readiness.
- `ttt tmux create --pane --harness`: the cheapest extra agent next to you — name chosen
  (`WINDOW-N`), messageable at once; `--pane NAME --harness` to pick the name. Then
  `ttt send NAME --wait -- 'task'`.
- `ttt tmux create --window auto`: a registered shell (`SHELL-N`), no harness and no wait.
  A nameless shell pane (`ttt tmux create --pane`) is registered as `WINDOW-N` immediately.
- Skip `--cwd` when the agent should share your directory (it inherits the session's); skip
  `--ready` (the harness knows its prompt); skip `--ready-timeout` (settings `wait.seconds`).
- Join once per chat, then run plain commands; never join again under another name.
- `--harness NAME` only when you need a specific one; the operator's settings decide what exists
  (`ttt tmux doctor` lists them).

## Rules

- Always shell-quote message bodies, ACK notes, and subjects as single arguments. `--` ends CLI
  options; it does not quote shell text. Use `ttt ack --all -- 'FOO BAR; BIZ'`, never bare prose.
  Prefer single quotes: double quotes still expand `$` and backticks. Escape an apostrophe as
  `'"'"'` (example: `ttt ack ID -- 'It'"'"'s done; tests passed'`). For complex message bodies,
  use `--file PATH` or stdin with a quoted heredoc delimiter, such as `<<'MESSAGE'`.
- Never poll. Do not run `ttt read` or `ttt inbox` in a loop; an empty `read --wait` already waits
  longer next time, and you will be notified the moment mail arrives — the wait itself is the
  notification, so while you wait nothing is pasted into your window.
- Use `ttt tmux create` for new teammates and `ttt tmux` for other terminal operations.
- Keep teammate window names short: at most 12 characters, so they fit the status bar.
- `ttt tmux capture` to look, `ttt tmux wait` to wait for the screen, `ttt send --wait` to wait for an answer.
- `--urgent` interrupts the teammate now. Use it only to stop harmful work or unblock a
  teammate waiting on you. Everything else is a normal send.
- Status updates carry a key so stale ones vanish: `ttt send NAME --replace status -- 'tests green'`.
- Add `--no-reply` when no answer is needed, so nobody spends a turn replying.
- Name the thread when it matters: `ttt send NAME --subject 'topic' -- 'your message'`.
- Expiring notes: `ttt send NAME --ttl SECONDS -- 'FYI only'`.
- Retract a stale message you sent: `ttt cancel MESSAGE_ID` (only while the recipient has not read it; `ttt cancel --replace KEY` retracts every pending one). A `ttt read` that says `(N cancelled)` means a sender retracted mail before you read it — nothing to do, do not go hunting for it.
- Read `ttt tmux capture` instead of asking "what are you doing".
- Notifications reach your seat (the pane your name resolves to) even when you are working in
  another pane of the window. A window with no registered agent is not a target.
- `broadcast --all` reaches every other agent in the session.
- If a command says `ttt needs a registered tmux pane or a joined chat`, run `ttt join --name NAME`.
  Use your teammate name; it can differ from its window name.
- Bodies are plain text read by a model: request first, context second, keep them short.
- A window named like a command needs the explicit form: `ttt send NAME -- 'message'`.

## If `ttt` is missing

It installs with `pnpm add -g @tasarren/ttt` (or `pnpx @tasarren/ttt …` one-shot) and needs
Node 24.11+ and tmux. If you cannot install it, tell the user instead of improvising.

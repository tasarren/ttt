---
name: ttt
version: 0.2.4
description: "Send, read, reply to, or retract TTT teammate mail from a joined chat or tmux pane. Use for ttt notices, native wake, sender warnings, or commands such as ttt send, ttt read, ttt ack, ttt cancel, and ttt tmux create."
---

# ttt — talk to teammates

`ttt` sends durable mail between named teammates in joined chats or tmux panes. In a plain tmux shell,
your first `ttt` run registers the pane. `ttt tmux create` registers teammate panes at creation. A window
name is not a teammate name. `ttt whoami` prints your name. Other teammates are not subagents.
`ttt teammate list` lists your session's teammates with their harness and window (`--all` for every session).

## Start here

**Join a chat.** In a Claude Code, Codex, OpenCode or Antigravity CLI (`agy`) chat, inside tmux or not, run
`ttt join [SESSION] --name NAME` before other messaging commands. The chat ID decides who you are,
never the pane. Without `SESSION`, the pane's session is used, else the project folder's name. Without `--name` you get a generated name such
as `codex-01a2`. A name held by another open chat fails with `S:N is held by ...`. To reclaim your own teammate
after Claude `/clear` or a fork, run `ttt join SESSION --name NAME --replace`.
**Before you close a chat**, write your handoff notes to a file and run `ttt leave --handoff PATH`.
The next chat that joins your teammate sees `handoff: PATH` and should read that file first.
A plain shell in a pane needs no join; its pane is its identity. Cross-session sends use
`SESSION:NAME` targets; mail from another session shows its sender as `SESSION:NAME`. `ttt whoami` is a diagnostic, never a required setup step.
`ttt setup` installs the TTT prompt hook or OpenCode plugin for every installed harness (`ttt setup HARNESS` for one). A prompt can show unread mail
or remind an unjoined chat to run `ttt join`.

For `ttt tmux` verbs, `--session S` after the verb selects the target session, not your identity.

- New shell window: `ttt tmux create --window REVIEWER` or explicitly `--shell`.
- New shell pane: `ttt tmux create --pane TESTER` (your window), or add `--in REVIEWER`.
- Start the configured harness: `ttt tmux create --window auto --harness` or `ttt tmux create --pane --harness`.
- Pick a harness: `ttt tmux create --window REVIEWER --harness opencode2`.
- Run a command: `ttt tmux create --pane TESTS -- pnpm test --watch`.

Every created pane is registered and messageable immediately, including shells and commands.
No program flag means a plain shell; launch a harness manually there whenever you want.
Shell, harness, and custom command choices are exclusive. Existing windows are refused;
creation never adopts or restarts a running window. Use `ttt tmux create --help` for options.

## Native wake

New mail can start a turn in an idle, joined chat without a pane paste or `ttt read --wait`.
The wake carries an unread notice, not the subject or body. A notice does not mark mail read. Tested modes:

- **OpenCode 2.2.7:** A registered shared background service must serve the chat. Native wake does
  not support `--standalone`, `--server`, or a disabled service. If no registration serves the chat,
  join still works and prints `no OpenCode service registration serves this chat; it gets no native wake`.
- **Codex 0.167.2:** Wake needs the shared app-server control socket and a loaded thread. `--no-daemon`
  is not supported. `codex queue` can accept a notice for an unloaded thread, but it will not wake
  the chat. Open the thread to get the queued notice. TTT does not resume the thread.
- **Claude Code 2.1.322:** Install the `SessionStart` and `FileChanged` hooks with `ttt setup claude`.
  If you ran setup before, rerun it in the same scope. Include `--project` if you used it before.
  Use a trusted workspace with hooks enabled. The chat's `SessionStart` hook registers its trigger file.
  Native wake does not support `claude --bg`.
- **Antigravity CLI (`agy`), host lab only:** Install the hooks with `ttt setup antigravity`. A new
  notice arrives as a system message at your next model call, also mid-turn. The daemon wakes you
  only when your last turn ended idle. Urgent mail always goes and steers the running turn.

OpenCode and Codex queue normal notices when busy. `--urgent` skips batching and asks those routes to
steer the running turn. If Codex steering fails before the attempt ends, TTT tries to queue the notice.
Claude Code uses the same hook for normal and urgent mail. TTT does not request steering there.

After upgrading from v0.2.3, run `ttt join SESSION --name NAME` from the existing chat with its current
session and name. This saves its wake route. A bare `ttt join` only reports the existing binding.

If the route accepts, TTT skips the pane paste. If the route is missing or fails, TTT can paste to an
eligible bound pane when tmux delivery is enabled. An active TTT prompt hook or plugin can still show
unread mail on the next prompt.

If mail you sent to another teammate stays unread and unexpired for `wake.warnSeconds` seconds
(default 300) without an accepted wake or pane paste, your prompt notice or `ttt read --count` (on stderr) can show this warning:

```text
ttt: could not wake NAME for MESSAGE_ID; it waits for NAME's next prompt
```

TTT shows it at most once per message and recipient.
This is not incoming mail. Use `ttt thread MESSAGE_ID` to check its receipt. `wake.enabled` defaults
to `true`. The operator can set it to `false` to disable native wake and sender warnings, not pane
delivery or prompt hooks.

## The loop (follow it exactly)

1. If a TTT unread notice says `Run: ttt read`, run `ttt read` **once**.
2. Handle each message in the batch. Follow its `reply:` line:
   - If it lists a reply command, use `ttt reply MESSAGE_ID -- 'your answer'`. Do not ack the message
     or start a new thread for the answer.
   - If it says `reply: none needed`, run `ttt ack MESSAGE_ID -- 'short note'`. The ACK is not a message
     to the sender.

- If native wake works for this chat, end your turn when idle. No wait is required.
- Otherwise, use one `ttt read --wait` per idle period. It returns when mail arrives or the wait expires.
  With defaults, empty waits lengthen to 120, 180, 240, then 300 seconds. An arrival resets the delay.
  Do not poll or pass `--timeout` to bypass the ramp. After five empty waits, the next call tells you
  to end your turn. Follow that instruction.
- If you need an answer to continue, use `ttt send NAME --wait -- 'question'` or
  `ttt reply ID --wait -- 'answer'`. These waits print only mail from that thread. Follow each
  message's `reply:` line. To see headers for other unread mail, use `ttt read --headers-only`.
- A live wait suppresses new wake and pane paste attempts for the mail it covers. A reply wait covers
  only its thread.
- If you do not need an answer now, send without `--wait`. Use `--no-reply` if no answer is needed.
- Never `--wait` when the teammate might be waiting on you (ttt refuses the obvious case; the rest is on you).
- When you need the human owner, run `ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] -- 'text'`.
  It shows a desktop notification only: no mail, no reply. Name a file with `--file` for details.

## Commands

| Need | Run |
|---|---|
| Message a teammate | `ttt send NAME -- 'your message'` (`--file PATH` for multi-line; add `--wait` to block until the reply) |
| Idle: wait for mail to come to you | `ttt read --wait` (returns on arrival or at the timeout) |
| Reply | `ttt reply MESSAGE_ID -- 'your answer'` (`--to receiver` to widen, `--to thread` for group threads; add `--wait` to block until the reply lands) |
| Group thread | `ttt send A B --subject 'topic' -- 'message'`, then `ttt reply ID --to thread -- 'answer'` |
| Several named recipients | `ttt send A B -- 'message'`. List names without `--all` to include teammates without a stamped pane. |
| Every teammate of your session | `ttt send --all -- 'message'` (skips you and scratch `W-N` names) |
| Triage a busy mailbox (stays unread) | `ttt read --headers-only`, or `ttt read --count` for the number |
| Mark handled | `ttt ack MESSAGE_ID -- 'note'`, or `ttt ack --all -- 'note'` for the whole mailbox |
| Retract a stale message you sent | `ttt cancel MESSAGE_ID` (only while unread; `ttt cancel --replace KEY` retracts every pending one). The recipient's next `ttt read` says `(N cancelled)` instead of showing it |
| Check delivery | `ttt thread MESSAGE_ID`: each message lists its receipts (`q/n/r/a` = queued/notified/read/acked; `cancelled` when retracted; `by NAME` when someone else read, acked, or cancelled) |
| Full thread | `ttt thread MESSAGE_ID` (header shows `topic:` + `members:`; `--headers-only` to triage without receipts) |
| List threads | `ttt threads` (newest first; `--state open\|closed\|stale`, `--with NAME`, `--op NAME`) |
| Title, close or reopen a thread you took part in | `ttt thread ID --title 'text'`, `ttt thread ID --close`, `ttt thread ID --reopen` |
| Answer in a closed thread | `ttt reply ID --reopen -- 'answer'` (a plain reply fails `THREAD_CLOSED`) |
| Rename yourself | `ttt teammate rename NEWNAME` (yourself only; your live pane's stamp and old-named window follow, else `# no live tmux pane to update`, exit 0; the old name answers `RENAMED`) |
| Peek at another agent's screen | `ttt tmux capture NAME --lines 40` (their seat, never the focused one; `--grep PATTERN`, or `--around PATTERN --context N`; TUI chrome is cleaned unless `--raw`) |
| Who are my teammates, their harness and window | `ttt teammate list` (`--session S`, `--all`, `--json`) |
| Who/where am I (session, name, window, pane) | `ttt whoami` (wrong window = broken runner env) |
| Sessions: list, create (with tmux), rename | `ttt session list`, `ttt session create [--name N] [--tmux]`, `ttt session rename [OLD] NEW` |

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
| Stop what a teammate's pane is running | `ttt tmux press NAME C-c` (use before `--urgent` messages when a process, not the agent, is the problem) |
| Wait for a teammate's screen to show something | `ttt tmux wait NAME --for REGEX` |
| Drive a program in a teammate's pane | `ttt tmux type` / `ttt tmux press` (never for messages — those go through `ttt send`) |
| Remove a window | `ttt tmux close` |
| Rename a window with no agent | `tmux rename-window -t OLD NEW` (rename yourself with `ttt teammate rename`) |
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
- `--harness NAME` only when you need a specific one; the operator's settings decide what exists
  (`ttt tmux doctor` lists them).

## Rules

- Always shell-quote message bodies, ACK notes, and subjects as single arguments. `--` ends CLI
  options; it does not quote shell text. Use `ttt ack --all -- 'FOO BAR; BIZ'`, never bare prose.
  Prefer single quotes: double quotes still expand `$` and backticks. Escape an apostrophe as
  `'"'"'` (example: `ttt ack ID -- 'It'"'"'s done; tests passed'`). For complex message bodies,
  use `--file PATH` or stdin with a quoted heredoc delimiter, such as `<<'MESSAGE'`.
- Never run `ttt read` in a polling loop.
- Use `ttt tmux create` for new teammates and `ttt tmux` for other terminal operations.
- Keep teammate window names short: at most 12 characters, so they fit the status bar.
- `ttt tmux capture` to look, `ttt tmux wait` to wait for the screen, `ttt send --wait` to wait for an answer.
- `--urgent` does not guarantee an interruption. Use it only to stop harmful work or unblock a teammate waiting on you.
- Status updates carry a key so stale ones vanish: `ttt send NAME --replace status -- 'tests green'`.
- Add `--no-reply` when no answer is needed, so nobody spends a turn replying.
- Name the thread when it matters: `ttt send NAME --subject 'topic' -- 'your message'`.
- Expiring notes: `ttt send NAME --ttl SECONDS -- 'FYI only'`.
- Retract a stale message you sent: `ttt cancel MESSAGE_ID` (only while the recipient has not read it; `ttt cancel --replace KEY` retracts every pending one). A `ttt read` that says `(N cancelled)` means a sender retracted mail before you read it — nothing to do, do not go hunting for it.
- Read `ttt tmux capture` instead of asking "what are you doing".
- A pane paste targets your bound pane, even when another pane has focus. A window with no registered teammate is not a target.
- If a command says `ttt needs a registered tmux pane or a joined chat`, run `ttt join --name NAME`.
  Use your teammate name; it can differ from its window name.
- Bodies are plain text read by a model: request first, context second, keep them short.
- Always name the command: `ttt send NAME -- 'message'`. Run `ttt help admin` for setup, daemon and store commands.

## If `ttt` is missing

Install with `pnpm add -g @tasarren/ttt`, or use `pnpx @tasarren/ttt …` once. TTT requires Node.js
26.12.1 or newer. Pane operations require tmux. If you cannot install TTT, tell the user.

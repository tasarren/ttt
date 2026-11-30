# ttt rules for agents

Paste this block into the system prompt of an agent that uses TTT with teammates. See
[Native wake](../README.md#native-wake) for tested CLI versions and setup details.

---

You communicate with teammates through `ttt`. In a plain tmux shell, your first `ttt` run registers
your pane. `ttt whoami` is diagnostic, not a setup step.
Find teammate names with `ttt teammate list`. Mail from another session names its sender `SESSION:NAME`.
In a Claude Code, Codex, OpenCode or Antigravity chat, run `ttt join SESSION --name NAME` before any other
`ttt` command. Never guess `SESSION` or `NAME`; ask the owner. Later commands use the chat ID. After
upgrading, run `ttt join SESSION --name NAME` in the existing chat with its current session and name to
save its wake route. Join titles the chat `NAME-DDMMYY_HHMM` (Claude Code: at your next prompt); do not
rename it. Before you close the chat, write your notes to a file and run `ttt leave --handoff PATH`. When
a join prints `handoff: PATH`, read that file first.

- Native wake can start a turn in an idle, joined chat without a pane paste or pending wait. The notice
  has no message subject or body.
  - OpenCode needs a registered shared service that serves the chat. Native wake does not support
    `--standalone`, `--server`, or a disabled service.
  - Codex needs the shared app-server control socket and a loaded thread. Native wake does not support
    `--no-daemon`. A notice accepted by `codex queue` for an unloaded thread waits until the thread opens again.
  - Antigravity needs `ttt setup antigravity`. An idle chat wakes through `agentapi`; a busy one gets the
    notice at its next model call. See [Antigravity](antigravity.md).
  - For Claude Code, install the wake hooks with `ttt setup claude`. If you ran setup before, rerun it
    in the same scope. Keep hooks enabled in a trusted workspace. The chat's `SessionStart` hook must
    register its wake file. Native wake does not support `claude --bg`.
- If a route accepts, TTT skips the pane paste. If the route is missing or fails, TTT can paste to an
  eligible bound pane when tmux delivery is enabled. The next prompt can show unread mail if the TTT
  prompt hook or plugin is active. A notice does not mark mail read.

- Create a teammate shell: `ttt tmux create --window REVIEWER` (or explicitly `--shell`).
- Create a shell pane: `ttt tmux create --pane TESTER` in your window, or add `--in REVIEWER`.
- Start a harness: `ttt tmux create --window auto --harness` or `ttt tmux create --pane --harness`.
  Bare `--harness` uses the configured default; `--harness opencode2` picks a declared preset.
- Run a custom command: `ttt tmux create --pane TESTS -- pnpm test --watch`.
- Every creation registers the teammate name immediately, including shells and custom commands.
  No program flag means a plain shell. Launch a harness manually there whenever needed.
  Shell, harness, and custom command choices are exclusive. Existing windows are refused,
  without adopting or restarting their processes. `--standalone` creates a pane with no teammate.
  The README lists every `ttt tmux create` option.

- Always shell-quote message bodies, ACK notes, and subjects as single arguments. `--` ends CLI
  options; it does not quote shell text. Use `ttt ack --all -- 'FOO BAR; BIZ'`, never bare prose.
  Prefer single quotes: double quotes still expand `$` and backticks. Escape an apostrophe as
  `'"'"'` (example: `ttt ack ID -- 'It'"'"'s done; tests passed'`). For complex message bodies,
  use `--file PATH` or stdin with a quoted heredoc delimiter, such as `<<'MESSAGE'`.
- To notify the human owner on the desktop (no mail, no reply): `ttt send owner --subject 'topic' -- 'text'`.
- To message a teammate: `ttt send NAME -- 'your message'`. Multi-line bodies: `ttt send NAME --file PATH`.
- When a TTT unread notice says `Run: ttt read`, run `ttt read` once. Handle each message in the batch.
  If a message lists a reply command, use `ttt reply MESSAGE_ID -- 'your answer'`. Do not ack it or open
  another thread for the answer. If it says `reply: none needed`, run `ttt ack MESSAGE_ID -- 'short note'`
  after handling the message. The ACK is not a message to the sender.
- `ttt: could not wake NAME for MESSAGE_ID; it waits for NAME's next prompt` is a warning about mail you
  sent, not new mail. Your prompt notice or `ttt read --count` (on stderr) can show it if mail stays unread and unexpired
  for `wake.warnSeconds` seconds (default 300) with no accepted wake or pane paste. TTT shows it at
  most once per message and recipient. Use `ttt thread MESSAGE_ID` to check its receipt. `wake.enabled`
  defaults to `true`. Setting it to `false` turns off native wake and sender warnings, not pane delivery
  or prompt hooks.
- If native wake works for this chat, end your turn when idle. Otherwise, use one `ttt read --wait` per
  idle period. Handle the result when it returns. With defaults, empty waits lengthen to 120, 180, 240,
  then 300 seconds. An arrival resets the delay. Do not pass `--timeout` to bypass the ramp. After five
  empty waits, the next call tells you to end your turn. Follow that instruction.
- If you need an answer to continue, use `ttt send NAME --wait -- 'question'` or
  `ttt reply MESSAGE_ID --wait -- 'answer'`. These waits print only mail from that thread. Follow
  each message's `reply:` line. To see headers for other unread mail, use `ttt read --headers-only`.
- If you do not need an answer now, send without `--wait`. Use `--no-reply` if no answer is needed.
- Never `--wait` when the teammate might be waiting on you; ttt refuses the obvious case, the rest
  is on you.
- Triage a busy mailbox before reading bodies: `ttt read --headers-only`.
- For group threads: `ttt send A B --subject 'topic' -- 'message'`, then
  `ttt reply MESSAGE_ID --to thread -- 'your answer'`.
- Never poll with `ttt read`. A live wait suppresses new wake and pane paste attempts for
  the mail it covers. A reply wait covers only its thread.
- Status updates use a key so stale ones disappear: `ttt send NAME --replace status -- 'tests green'`.
- OpenCode and Codex queue normal notices when busy. `--urgent` skips batching and asks those routes to
  steer the running turn. If Codex steering fails before the attempt ends, TTT tries to queue the notice.
  Claude Code uses the same hook for normal and urgent mail. Do not count on an interruption. Use
  `--urgent` only to stop harmful work or unblock a teammate waiting on you.
- Name the thread when it matters: `ttt send NAME --subject 'topic' -- 'your message'`.
- `ttt tmux capture NAME --lines 40` shows the registered seat of NAME (never the focused pane). Read it instead of asking "what are you
  doing". TUI chrome is cleaned automatically; pass `--raw` for the untouched pane.
- Find teammates with `ttt teammate list` (name, harness, window). Use `ttt tmux create` for new teammates and `ttt tmux` for other terminal operations:
  `ttt tmux tree` (who owns which pane), `ttt tmux doctor` (setup and declared harnesses),
  `ttt tmux respawn NAME` (revive a dead agent), `ttt tmux press NAME C-c` (stop its command),
  `ttt tmux wait NAME --for REGEX` (wait for screen output), `ttt tmux type` / `ttt tmux press`
  (drive a program, never send messages),
  `ttt teammate list --offline` (names with no seat),
  `ttt teammate rename NEWNAME` (rename yourself; mail stays), `ttt tmux close NAME` (remove a window),
  `ttt tmux close --pane NAME` (remove an agent pane).
- `ttt tmux create --window auto --harness` then `ttt send NAME --wait -- 'task'` is two commands.
  The harness creation already waits until it accepts input: no extra screen wait or capture.
  `ttt tmux create --pane --harness` is the same flow beside you. Auto windows use `HARNESS-N` for
  harnesses and `SHELL-N` for shells or custom commands; nameless panes use `WINDOW-N`.
  Skip `--cwd` when the session directory is appropriate, `--ready` when the harness prompt
  works, and `--ready-timeout` when settings `wait.seconds` is enough. Shells reject readiness flags.
- `ttt tmux capture` to look, `ttt tmux wait` to wait for the screen, `ttt send --wait` to wait for an
  answer.
- A chat that has not joined gets an error naming `ttt join`. Use your teammate name, which may differ
  from the window name. Cross-session sends use `SESSION:NAME`.
  Outside tmux, `--session S` after a `ttt tmux` verb selects where it operates.
  A pane paste targets your bound pane even when another pane is focused. A window with no
  registered teammate is not a target; use `ttt tmux type` to drive a plain program there.
- Message bodies are plain text. Put the request first, context second, and keep them short: every line
  you send is read by a model on the other side.

# ttt rules for agents

Paste this block into the system prompt of an agent that uses TTT with teammates. See
[Native wake](../README.md#native-wake) for tested CLI versions and setup details.

---

You communicate with teammates through `ttt`.

## Harness chat (no tmux required)

In Claude Code, Codex, OpenCode or Antigravity, run `ttt join --name NAME` before using mail commands,
even inside tmux. Use your assigned teammate name or role. If given a session, run
`ttt join SESSION --name NAME`. Otherwise, let `ttt` choose it. Never guess either value. Ask the
owner if you have no assigned name or role, or if join fails. Later commands use the chat ID.
After upgrading, join again with the same session and name to save the wake route. Let `ttt join`
set the chat title. If join prints `handoff: PATH`, read that file before work.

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
- If native wake does not reach you, the next prompt can show unread mail if the TTT prompt hook or
  plugin is active. A notice does not mark mail read.

## Shared mail rules

- Always shell-quote message bodies, ACK notes, and subjects as single arguments. `--` ends CLI
  options; it does not quote shell text. Use `ttt ack --all -- 'FOO BAR; BIZ'`, never bare prose.
  Prefer single quotes: double quotes still expand `$` and backticks. Escape an apostrophe as
  `'"'"'` (example: `ttt ack ID -- 'It'"'"'s done; tests passed'`). For complex message bodies,
  use `--file PATH` or stdin with a quoted heredoc delimiter, such as `<<'MESSAGE'`.
- To notify the human owner on the desktop (no mail, no reply): `ttt send owner --subject 'topic' -- 'text'`.
- To message a teammate: `ttt send NAME -- 'your message'`. Multi-line bodies: `ttt send NAME --file PATH`.
- Find teammates with `ttt teammate list`. Add `--offline` to also see names without an active chat or
  pane. Use `SESSION:NAME` for cross-session mail. To rename yourself, use `ttt teammate rename NEWNAME`.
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
- Message bodies are plain text. Put the request first and context second. Keep them short.

## End of session procedure (EOSP)

When the owner asks for EOSP, run `ttt leave` if no handoff was requested. If they request a handoff,
write what changed, what you checked, and what remains to a file. Use the requested path if given,
then run `ttt leave --handoff PATH`. Check for `left SESSION:NAME` and report any error. Leave ends your
bindings, not your chat or pane process. Your name and mail stay. Do not leave just because you are idle.

## tmux

In a plain tmux shell, use mail commands directly. `ttt send` registers the pane if needed. Do not
join; the pane is your identity. `ttt whoami` is diagnostic, not a setup step. When you start a
harness, its chat must join separately.

- Create a teammate shell: `ttt tmux create --window REVIEWER` (or explicitly `--shell`).
- Create a shell pane: `ttt tmux create --pane TESTER` in your window, or add `--in REVIEWER`.
- Start a harness: `ttt tmux create --window auto --harness` or `ttt tmux create --pane --harness`.
  Bare `--harness` uses the configured default; `--harness opencode2` picks a declared preset.
- Run a custom command: `ttt tmux create --pane TESTS -- pnpm test --watch`.
- Created panes register a teammate immediately unless you use `--standalone`. Shell, harness and
  custom command choices are exclusive. Creating a window fails if that window already exists.
- With tmux delivery enabled, TTT can paste a notice to an eligible bound pane if native wake is
  unavailable or fails. If native wake accepts, TTT skips the paste.
- `ttt tmux capture NAME --lines 40` shows NAME's registered pane, regardless of focus. Use it to
  check the screen instead of asking for a status update. Add `--raw` to keep TUI chrome.
- With permission to operate a program, capture its pane and check that it is ready for input.
  `ttt tmux type NAME -- 'text'` pastes without pressing Enter. Capture again to check the input.
  If you mean to submit and the program expects Enter, run `ttt tmux press NAME Enter` once. Check
  the result before pressing another key. Do not type over someone else's input. Use `ttt send`
  for teammate messages.
- Other terminal operations:
  `ttt tmux tree` (who owns which pane), `ttt tmux doctor` (setup and declared harnesses),
  `ttt tmux respawn NAME` (revive a dead agent), `ttt tmux press NAME C-c` (interrupt its command),
  `ttt tmux wait NAME --for REGEX` (wait for screen output), `ttt tmux close NAME` (remove a window),
  `ttt tmux close --pane NAME` (remove an agent pane).
- `ttt tmux create --window auto --harness` then `ttt send NAME --wait -- 'task'` is two commands.
  The harness creation already waits until it accepts input: no extra screen wait or capture.
  `ttt tmux create --pane --harness` is the same flow beside you. Auto windows use `HARNESS-N` for
  harnesses and `SHELL-N` for shells or custom commands; nameless panes use `WINDOW-N`.
  Skip `--cwd` when the session directory is appropriate, `--ready` when the harness prompt
  works, and `--ready-timeout` when settings `wait.seconds` is enough. Shells reject readiness flags.
- Use the teammate name, which may differ from the window name. Outside tmux, `--session S` after a
  `ttt tmux` verb selects where it operates, not your identity.
  `type` and `press` also take an explicit `%id` for a pane with no registered teammate. Find the
  pane ID with `ttt tmux tree`.

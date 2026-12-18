# ttt tmux: optional pane management

Load this only when a task needs tmux panes. Mail never needs it.

## Is tmux on?

- The tmux module is optional. `tmux.enabled` in `~/.ttt/config.jsonc` is `true`, `false` or `"auto"` (default: on when `tmux` is on `PATH`).
- When it is off, `ttt tmux ...` exits 2 with `tmux is disabled`. Do not install tmux, edit config or retry. Use mail, or tell the owner.
- Outside tmux, pane features do nothing and mail still works. Add `--session NAME` after a verb to address a session.

## Identity

- A harness chat joins with `ttt join`, even inside tmux. A plain tmux shell pane with tmux on gets its identity from its registered pane: no join.
- `ttt tmux create` registers the new pane as its own teammate, so mail reaches it before it runs ttt.

## Verbs

```sh
ttt tmux tree [--json]                          # sessions, windows, panes, agents
ttt tmux capture TARGET [--lines N] [--grep P]  # read a pane
ttt tmux type TARGET -- TEXT                    # type and submit
ttt tmux press TARGET KEY                       # C-c interrupts
ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]
ttt tmux create --window NAME|auto [--shell | --harness [NAME]]
ttt tmux create --pane [NAME] [--in WINDOW]
ttt tmux create-session NAME [--layout L] [--profile P] [--cwd DIR]
ttt tmux quiet [--off]                          # suppress/allow paste notices on this pane
ttt tmux close NAME | close --pane TARGET       ttt tmux respawn NAME [-- COMMAND]
ttt tmux save NAME | restore NAME               ttt tmux layout list|import|export
ttt tmux doctor [--json] [--strict]
```

TARGET is NAME (a registered agent's pane), WINDOW.N (pane index N) or `%id`. Exact options: `ttt tmux VERB --help`.

## Typing into a pane

1. Capture first: `ttt tmux capture TARGET`.
2. Do not type over unfinished input or into a busy harness turn. Wait or ask.
3. Check the prompt and your text, then `ttt tmux type` once. Do not resend Enter blindly.
4. Capture again to confirm.

Typing is for driving a program. To tell a teammate something, send mail.

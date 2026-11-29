<!-- Paste this block into the project's AGENTS.md or system prompt. -->
<!-- Replace <SESSION> and <NAME> before use. Edit the lines marked "project-specific". -->

## ttt

- Before any work, run `ttt join <SESSION> --name <NAME>`. Check the confirmed session and name in its output.
- Use `--replace` only to reclaim your own stale binding. For any other error, report the exact error text to the owner and stop. Do not pick another name or session.
- If `ttt` is missing, tell the owner.
- Ephemeral subagents do not join.
- Before you close this chat, write your handoff notes to a file and run `ttt leave --handoff PATH`.
  When you join and it prints `handoff: PATH`, read that file first.
- Load the `ttt` skill for send, read, reply and ack rules.

<!-- project-specific: edit or delete the next two items -->
- Team roster, roles and contact paths: [TEAM.md](.orchestrator/plans/prompts/TEAM.md).
  Your role prompt: `.orchestrator/plans/prompts/<ROLE>.md`.
- Put every debug pane (gdb, winedbg, Ghidra shells, log tails) in tmux window `DEBUG`, never `MAIN`.
  Create it with `ttt tmux create --window DEBUG --shell`, add panes with
  `ttt tmux create --pane NAME --in DEBUG`, and close your panes when the session ends.

<!-- TITLE: pending, Planner decides whether ttt join does this -->
- In a fresh session, set the chat title to `<NAME>-DDMMYY_HHMM` inside `execute`:
  `await tools.opencode.session.rename({ title: "<NAME>-DDMMYY_HHMM" })`. Verify the returned
  title. Do not rename your TTT identity, tmux window or pane.
<!-- /TITLE -->

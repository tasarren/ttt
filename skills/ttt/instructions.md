<!-- Paste this block into the project's AGENTS.md or an agent's system prompt. ttt setup does not add it. -->
<!-- Supply each agent's name or role. Include a session only if the project assigns one. -->

## ttt

- Ephemeral subagents do not join.
- **Harness chat, even inside tmux:** Run `ttt join --name <NAME>` before work. Use your assigned
  teammate name or role. If you have neither, ask the owner. If given a session, use
  `ttt join <SESSION> --name <NAME>`. Check the session and name in the output. Do not guess either.
  - Use `--replace` only to reclaim your own stale binding. For any other error, report the exact error
    to the owner and stop. Do not pick another name or session.
  - If join prints `handoff: PATH`, read that file before work. Let `ttt join` set the chat title.
- **Plain tmux shell (only when the tmux module is on):** Do not join. The registered pane gives you your
  identity. tmux is optional: anywhere else, a chat needs `ttt join`.
- **EOSP (end of session procedure):** When the owner asks for EOSP, run `ttt leave`, or write a
  handoff first and use `ttt leave --handoff PATH` if requested. Do not leave just because you are idle.
- Load the `ttt` skill for send, read and reply rules. Use `ttt` commands only; never open its socket or database.
- If `ttt` is missing, tell the owner.

<!-- Project-specific: fill in or remove these links. -->
- Team roster, roles and contact paths: `<TEAM_FILE>` (placeholder: your project's roster file).
  Your role prompt: `<ROLE_PROMPT_FILE>` (placeholder: your project's prompt for `<ROLE>`).

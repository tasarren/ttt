---
title: Supported harnesses
description: Supported AI agent harnesses for ttt (Claude Code, Codex, OpenCode v2, Antigravity CLI), presets, ttt hook, and verified versions matrix.
---

# Supported harnesses

`ttt` supports native hooks, chat titles, pane border labels, and idle native wake for four terminal agent harnesses. See [Limitations](../limitations.md) for full scenario qualifications and unsupported clients.

## Verified versions matrix

| Component | Verified version(s) | Notes |
| --- | --- | --- |
| Node.js | `>=26.12.1` | Required for SQLite support. |
| tmux | `3.2`, `3.4`, `3.8` | Optional; CI Docker matrix tests all three (`3.4` default). |
| Claude Code | `2.1.322` | Host lab verified; Docker `verify` tests latest release. |
| Codex | `0.167.2` | Host lab verified; Docker `verify` tests latest release. |
| OpenCode | `2.2.7` | Host lab verified in shared-service mode (`--standalone` has no wake route). |
| Antigravity CLI (`agy`) | `1.5.20` | Host lab tested; not run in the Docker lab. |

GUI clients, Cursor, Grok, and Claude Code background sessions (`claude --bg`) do not have supported native wake.

## Setup with `ttt setup`

Run `ttt setup` to install TTT hooks or plugins for every installed harness whose user config directory exists (`~/.claude`, Codex home, OpenCode config folder, `~/.gemini`). Target one harness with `ttt setup claude|codex|opencode|antigravity`.

- User scope is the default.
- Pass `--project` to write at the top folder of the current git checkout (with no harness argument, `--project` configures all four).
- Pass `--remove` to remove only TTT entries while leaving unrelated configuration intact. Claude `--remove` also deletes `<TTT_HOME>/wake/`.
- Setup refuses to rewrite a config file it cannot parse.

| Harness | Installed entries | Requirements for native wake | While chat is busy |
| --- | --- | --- | --- |
| **Claude Code** | `UserPromptSubmit`, `SessionStart` (`--watch`), `FileChanged` (`--wake`, `asyncRewake: true`), `SessionEnd` (`--end`) | Trusted workspace with hooks enabled; `SessionStart` must register its wake file. Not supported for `claude --bg`. | Same hook handles normal and urgent mail; hook reads mail itself. TTT does not request steering. |
| **Codex** | `UserPromptSubmit`, `SessionStart` (`--start`). No `SessionEnd`. | Shared app-server control socket at `<CODEX_HOME>/app-server-control/app-server-control.sock`. `--no-daemon` is not supported. Run `/hooks` once to trust. | Normal wakes queue for next turn; urgent wakes request steering via `turn/start` (falls back to queue). |
| **OpenCode v2** | Plugin copied to `<TTT_HOME>/opencode-plugin` (server + TUI parts) | Registered shared background service serving the chat. `--standalone`, `--server`, and disabled services have no wake route. | Normal wakes queue for next turn; urgent wakes steer the running turn. |
| **Antigravity CLI (`agy`)** | `ttt` hook group with `PreInvocation` and `Stop` in `~/.gemini/config/hooks.json` (`--project`: `.agents/hooks.json`) | Trusted folder, `Stop` hook idle mark, and a `ttt` command run in the agent shell to write the route file. See [Antigravity CLI](./antigravity.md). | Normal wakes go only to idle chats (`Stop` continues once for unseen reply-needed/urgent mail); urgent wakes steer at next model call. |

## Wake routes (no secrets in SQLite)

`ttt join` stores only the wake route address in the board database, never credentials:

- **OpenCode:** path to the shared service registration file serving the chat.
- **Codex:** `CODEX_HOME` (default `~/.codex`) and working directory.
- **Claude Code:** trigger path at `<TTT_HOME>/wake/<session_id>`.
- **Antigravity CLI:** paths to `<TTT_HOME>/wake/antigravity-<chat>.route` (mode `0600`, holds server address and CSRF token) and `agentapi`.

If a route is missing or refuses, the daemon logs `ttt: wake for NAME refused: REASON` and falls back to an eligible bound pane paste (when tmux delivery is enabled). Mail stays unread if neither path accepts.

## Harness presets in config

The optional `harnesses` section in `~/.ttt/config.jsonc` declares which harnesses `ttt tmux create --harness` may start:

- When `harnesses` is **absent**, all shipped presets (`claude`, `opencode`, `opencode2`, `codex`) are allowed with no default.
- When `harnesses` is **present**, only declared names are allowed and **exactly one** must set `"default": true`.
- Per-entry keys: `bin` (command override), `ready` (regex override; invalid regex exits `2`), `default` (boolean), `limited` (placeholder regex for out-of-tokens detection, not matched yet).
- Overriding `ready` drops the preset's built-in note.

See [Configuration reference](../../reference/config.md) for schema bounds.

## How `ttt hook` works

Prompt hooks call `ttt hook HARNESS` (with JSON on stdin for Claude, Codex, and Antigravity, or arguments for OpenCode):

- Resolves caller by chat ID first, then pane. Unjoined chats receive no output (agents outside `ttt` see no `ttt` text).
- Prints a bounded unread notice (max `8,000` bytes) containing counts, thread IDs, and any eligible [sender warnings](../concepts.md#sender-warnings). Never prints message bodies.
- Never registers a teammate or changes receipt state (its only join is silent auto-rejoin of an `offline` teammate).
- Exits `0` within `15` seconds even on failure so the user prompt is never blocked.
- For OpenCode, the first line stays `ttt: joined as S:T` so the plugin keeps the system prompt prefix cached and appends mail lines at the end of messages.

## Further reading

- [Antigravity CLI (`agy`) details](./antigravity.md)
- [Limitations matrix](../limitations.md)
- [Core concepts](../concepts.md)

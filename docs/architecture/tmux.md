---
title: tmux Architecture
description: Semantic tmux adapter design, user options, identity evidence, quiet delivery gate, and reversible session profiles.
---

# tmux Architecture

`@ttt/tmux` is an optional module (`tmux.enabled`: `true`, `false`, or `"auto"`) that provides a semantic tmux API over explicit target IDs (`@n` windows, `%n` panes). There is no raw-command passthrough, and global (`-g`) options are never written.

For CLI commands and flags, see [CLI Reference](../reference/cli.md). For user setup, layouts, and workflows, see [tmux Guide](../guide/tmux.md).

## Adapter composition

`Tmux` composes cohesive classes over a single injectable `TmuxRunner` — the only substitution boundary, allowing tests to inject a fake or target a private server socket:

| Member | Class | Responsibility |
| --- | --- | --- |
| `inventory` | `Inventory` | Typed session/window/pane listing, badge reads, server info, and fail-closed identity snapshots. |
| `sessions` | `Sessions` | Create detached sessions, rename by name or `$id`, and kill sessions. |
| `identity` | `Identity` | Caller detection from `$TMUX_PANE` only and verified `TmuxBindingEvidence`. |
| `windows` | `Windows` | Find (lowest `@n` wins on duplicate names), open, close, rename, capture legacy checksum layout, and apply layout. |
| `panes` | `Panes` | Deduplicated stamping, split, kill, idempotent respawn (`-k`), and dead-pane checks. |
| `input` | `Input` | Private-buffer bracketed paste, quiet-gated `sendText`, and key presses. |
| `screen` | `Screen` | Screen quiet detection (hashes only), `capture-pane`, regex `waitFor`, and `refresh-client -S`. |
| `options` | `Options` | Scoped reads/writes (`server`, `session`, `window`, `pane`) and reversible `pin`/`restore`. |
| `hooks` | `Hooks` | Session-scoped hook installation, listing, and failure lookup in `show-messages`. |
| `setup` | `Setup` | Reversible `agents` profile application, window normalization, check, and revert. |

## Failure vocabulary

`createRunner` binds socket selection (`-S` overrides `-L`) and a command timeout (default `5000 ms`). Non-zero exits map to a typed `TmuxError` over the closed `TmuxFailure` vocabulary:

`no_server` | `no_session` | `no_target` | `pane_dead` | `bad_option` | `no_client` | `timeout` | `unknown`

## User options (`@ttt_*`)

`packages/tmux/src/options.ts` is the single owner of every option name:

| Option | Scope | Purpose |
| --- | --- | --- |
| `@ttt_agent` | pane | Owning agent's window name (stamping deduplicates per session so one name sits in one pane). |
| `@ttt_harness` | pane | Harness running in the pane (for example, `claude`, `codex`, `opencode`). |
| `@ttt_command` | pane | Launch command line recorded for layout save. |
| `@ttt_title` | pane | Human-readable helper-pane border title (never set with `@ttt_agent`). |
| `@ttt_label` | pane | Display-only chat label (`HARNESS \| TEAMMATE @ TITLE`). Never read for routing. |
| `@ttt_label_cmd` | pane | `pane_current_command` when `@ttt_label` was written; borders hide stale labels if the command changes. |
| `@ttt_gui` | pane | Marks a GUI seat; notification delivery skips pastes there. |
| `@ttt_unread` | window | Unread message count shown on the window tab badge. |
| `@ttt_setup` | session | Profile name applied during setup (for example, `agents`). |
| `@ttt_prev_*` | same target | Saved original value written by `Options.pin` (`"<unset>"` when absent) for lossless `revert`. |

## Identity and fail-closed evidence

- **Caller detection (`Identity.detect`):** Uses `$TMUX_PANE` only. Never walks process ancestry (a shared harness service may parent commands from another pane) and never trusts the active tmux window.
- **Linked panes refused:** A pane linked into multiple sessions is refused.
- **Seat evidence (`Identity.evidence`):** Captures `ServerIdentity` (`socketPath`, `bootId`, `pid`, `startTime`), `SessionIdentity` (`id`, `created`, `name`), and `PaneIdentity` (`id`, `windowId`, `windowName`, `memberships`) across two snapshots. If the evidence shifts mid-read, `IdentityEvidenceError` is thrown instead of returning partial state.
- **Absence check (`Inventory.serverAbsent`):** Returns `true` only when the recorded server generation is provably gone (different boot, missing `/proc` record, or changed PID/start time). Unreadable evidence is never treated as absence.

## Agent seats and delivery

- **Single seat truth (`resolveAgent`):** A message target `NAME` resolves strictly to the pane stamped `@ttt_agent=NAME` in the session. A window name alone is never a stand-in for an agent.
- **Pane addressing (`parsePaneAddress`):** Accepts `NAME` (agent seat), `WINDOW.N` (base-index-aware `pane_index`), or `%id`.
- **Quiet delivery gate (`Input.sendText`):** Before clearing and pasting a notification, `Screen.waitForQuiet` hashes visible screen captures (8 steady samples `250 ms` apart, `15 s` cap) so a notice does not interrupt active human typing. `--urgent` skips the quiet gate.
- **Dead-pane and sync guards:** `send-keys` succeeds silently on dead panes, so callers check `isDead` first. `synchronize-panes` also blocks typable actions.
- **CLI subscriber boundary (`TmuxCliSubscribers`):** Reads its own `$TMUX_PANE`. On `cli.chat.joined` it only stamps `@ttt_agent` (when replacing in session); pane labeling (`@ttt_label`) happens exclusively on `cli.chat.titled`. Unread badges mirror on `cli.command.finished` when `mutating` is true.

## Reversible profiles and layouts

- **`agents` profile:** Applies opinionated session/window/server settings (rename off, `remain-on-exit` on, `synchronize-panes` off, index 1, `renumber-windows`, `history-limit` 10000, border/status formats, `focus-events` on, lower-only `escape-time`, assert-only `aggressive-resize`). Every pinned option saves its original under `@ttt_prev_*` so `revert` restores cleanly without an external state file.
- **Window normalization hook (`after-new-window`):** Applies window-scoped profile options to newly created windows and names unnamed windows `W-N` (lowest free `N`).
- **Layouts:** Captured as legacy checksum strings (`#{window_layout}`, including via `tmux -C display-message` on tmux 3.8 where attached clients print JSON V2). Floating panes (`"z"`) are refused because legacy layout strings omit them.

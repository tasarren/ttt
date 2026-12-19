---
title: Tmux guide
description: Optional tmux integration for ttt: setup, the agents profile, layouts, pane workflows, badges, and doctor checks.
---

# Tmux guide

The `@ttt/tmux` module is optional (`tmux.enabled`: `"auto"`, `true`, or `false`). Joined harness chats work without tmux. When tmux `3.2` or newer is enabled, `ttt tmux` provides normalized sessions, pane registration, layouts, badges, and terminal driving commands.

For exact CLI flags and subcommands, see the generated [CLI reference](../reference/cli.md). For internal protocol and hook design, see [Tmux architecture](../architecture/tmux.md).

## Key concepts

- **Seat:** the pane stamped `@ttt_agent=NAME` where a teammate's tmux notices land. A window name is not an agent; a window with no registered agent is an unknown target.
- **Scratch names:** hand-made windows (`prefix c`) named by tmux itself are renamed `W-N` (lowest free `N`) by the `after-new-window` hook and are skipped by `ttt send --all`.
- **Pane borders:** borders display `pane_id | harness | teammate @ title` while the program that wrote the label runs, else a helper title or `-`.
- **Unread badges:** after commands that change receipts, `ttt` mirrors each agent's unread count into `@ttt_unread`. A window tab displays `[N]` as the sum of unread mail across its seated agents.
- **GUI seats:** run `ttt tmux quiet` from a pane hosting a GUI app that does not read its console to stamp `@ttt_gui` and suppress paste notifications (`--off` clears it).

## Session setup

`ttt tmux create-session` and `ttt tmux restore` create a detached session normalized with the `agents` profile. They never rework an existing session.

```sh
ttt tmux create-session my-team --cwd ~/proj
ttt tmux restore my-layout --name my-team --cwd ~/proj
ttt tmux tree --session my-team
ttt tmux doctor --session my-team
```

`ttt tmux doctor` checks tmux version, socket, profile options, the `after-new-window` hook, binary path, `harnesses` configuration, duplicate `@ttt_agent` stamps, dead panes, history depth, and installed `ttt` skills (read-only).

## The `agents` profile

Mode meanings: **pin** sets the value and saves the original as `@ttt_prev_<key>` on the same target; **assert** reports drift without changing it; **lower-only** pins only when the current value is higher.

| Option | Scope | Value | Mode | Why |
| --- | --- | --- | --- | --- |
| `allow-rename`, `automatic-rename` | window | `off` | pin | Identity tracks window name |
| `remain-on-exit` | window | `on` | pin | Crashed agent keeps its window for `respawn` |
| `synchronize-panes` | window | `off` | pin | Prevents pastes from hitting every pane |
| `monitor-activity` | window | `off` | pin | Unread badge is the signal |
| `pane-border-status`, `pane-border-format` | window | `top`, formatted | pin | Shows pane ID, chat label, helper title, and `[dead]` |
| `window-status-format`, `window-status-current-format` | window | `#I:#W#{?@ttt_unread,[#{@ttt_unread}],}...` | pin | Displays unread badges in tabs |
| `base-index` | session | `1` | pin | Matches `prefix+N` |
| `pane-base-index` | window | `1` | pin | Consistent pane numbering |
| `renumber-windows` | session | `on` | pin | Avoids gaps after closing windows |
| `history-limit` | session | `10000` | pin | Capture depth (tmux < 3.7 applies to new panes only) |
| `destroy-unattached`, `detach-on-destroy` | session | `off` | pin | Detached sessions survive |
| `visual-activity`, `visual-bell`, `bell-action` | session | `off`, `none` | pin | Avoids terminal flashes |
| `status` | session | `on` | pin | Badges require a status bar |
| `aggressive-resize` | session | `on` | assert | Capture width follows attached client |
| `escape-time` | server | `10` | lower-only | Prompt Escape handling for TUIs |
| `focus-events` | server | `on` | pin | Required by TUI harnesses |

`ttt` never writes options with `-g`. Window options are applied per window ID and via the `after-new-window` hook running `ttt tmux _normalize-window #{window_id}` with an absolute binary path.

## Layouts

Layouts are stored as named records in the SQLite application store using JSONC text (comments and trailing commas allowed; unknown keys rejected). Use `ttt tmux layout import/export` to move layouts between files and the store.

```jsonc
{
  "version": 1,
  "cwd": "~/proj",
  "profile": "agents",
  "windows": [
    {
      "name": "CODER",
      "layout": "a3b2,160x40,0,0{111x40,0,0[111x29,0,0,0,111x10,0,30,2],48x40,112,0,1}",
      "panes": [
        { "command": "claude", "agent": true, "harness": "claude", "cwd": "." },
        { "command": "opencode", "agent": "SIDE", "harness": "opencode" },
        { "command": "pnpm test --watch", "title": "tests", "cwd": "app" },
        { "command": null }
      ]
    }
  ]
}
```

Key layout rules:

- `layout` is tmux's legacy checksum layout string. It is required for multi-pane windows, and its cell count must equal `panes.length`.
- `ttt tmux save` reads the legacy string via `tmux -C display-message` on tmux 3.8+ (floating panes are refused).
- `agent: true` seats an agent named like the window; a string seats that name; omitted seats no agent. One name seated twice in a window fails validation (exit `2`).
- `title` sets `@ttt_title` on helper panes and is refused on agent panes (exit `2`).
- `harness` is per pane and must match a declared harness at restore time (exit `2`).
- Restoring under the same session name reconnects to the existing durable mailbox. Existing windows by name are skipped (idempotent).
- `ttt tmux save` excludes its own pane, never reads `pane_start_command`, and saves idle shells as `null`.

## Pane and window workflow

Common operations (see [CLI reference](../reference/cli.md) for all flags):

```sh
# Create registered windows and panes (shell, harness, or custom command)
ttt tmux create --window REVIEWER --harness claude --cwd ~/proj
ttt tmux create --pane TESTER --in REVIEWER --shell
ttt tmux create --pane TESTS -- pnpm test --watch

# Inspect screen output (strips TUI chrome unless --raw is passed)
ttt tmux capture REVIEWER --lines 40
ttt tmux wait REVIEWER --for 'ready' --timeout 30

# Drive a ready program (never use type/press for teammate mail)
ttt tmux type REVIEWER -- 'status'
ttt tmux press REVIEWER Enter

# Recover or remove panes and windows
ttt tmux respawn REVIEWER
ttt tmux close --pane TESTER
ttt tmux close REVIEWER
```

- `ttt tmux create` registers the pane immediately unless `--standalone` is passed (`--standalone` refuses `--harness`).
- Harness creation waits for the configured ready prompt on the visible screen (`--ready REGEX` overrides; `--ready none` skips).
- `type` and `press` refuse dead panes and windows with `synchronize-panes` enabled.
- Outside tmux, pass `--session NAME` after the `ttt tmux` verb.

## Delivery and pane pastes

When native wake is unavailable or fails and tmux delivery is enabled, the daemon pastes one summary line into the recipient's bound pane (no message bodies, never marks mail read):

- Normal: `ttt: 3 new from A(2), B(1); 3 unread. Run: ttt read (none left means already read)`
- Urgent: `ttt: URGENT from NAME(1) [MESSAGE_ID]. Run: ttt read`

Before a normal paste, `ttt` waits for 2 seconds of screen quiet (up to 15 seconds). Urgent pastes skip quiet wait. A paste clears the input line (`C-u`) first, so it can erase typing in progress.

Every 30 seconds, the daemon checks bound panes and releases bindings for closed panes while keeping the teammate, mail, and any chat binding.

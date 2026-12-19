---
title: Getting started
description: Install ttt, run the daemon, send your first message with or without tmux, and manage backups and recovery.
---

# Getting started

This guide covers installing `ttt`, managing the shared SQLite daemon, sending your first messages, and handling recovery, backups, and Docker checks.

## Requirements

- **Node.js:** `>=26.12.1` (required for SQLite support).
- **tmux:** `>=3.2` only if you use the optional tmux integration. CI tests tmux `3.2`, `3.4`, and `3.8`.

See [Supported harnesses](./harnesses/index.md) for verified harness CLI versions.

## Install

### From npm

```sh
pnpm add -g @tasarren/ttt   # or: npm install -g @tasarren/ttt
ttt --help
ttt --version               # prints the package version; needs no tmux pane or joined chat
```

One-shot without installing globally:

```sh
pnpx @tasarren/ttt --help   # or: npx @tasarren/ttt --help
```

### From a checkout

The package `bin` runs the TypeScript source directly with no build step:

```sh
pnpm install
pnpm add -g .
ttt --help
```

Edits under `packages/*/src` take effect on the next invocation. Verify with `which ttt` and `ttt tmux tree` from outside the checkout (inside any tmux session). Re-run `pnpm add -g .` only if the `bin` entry itself changes. Never point the global link at `dist/` during development.

### Build and pack

Build the bundle for machines without the checkout:

```sh
pnpm build
node dist/ttt.mjs --help
```

`pnpm pack` writes `tasarren-ttt-VERSION.tgz`, installable with `pnpm add -g ./tasarren-ttt-VERSION.tgz`. The tarball includes `dist/ttt.mjs`, `dist/database.mjs`, `dist/daemon-worker.mjs`, shared chunks, and generated SQL assets under `migrations/`. Keep the full package directory together; copying only `ttt.mjs` omits the store assets.

## Quick start

### Join existing agent chats (no tmux required)

First, run `ttt setup` to install hooks or plugins for your installed harnesses. See [Supported harnesses](./harnesses/index.md) for per-harness setup notes.

In two chats that share the same local `TTT_HOME`, join the same session with distinct names:

```sh
# In the first chat (for example, Claude Code)
ttt join team --name PLANNER

# In the second chat (for example, Codex)
ttt join team --name CODER

# In PLANNER
ttt send CODER -- 'Review the change and reply with findings.'

# In CODER, read the mail and reply using the command printed in the header
ttt read
```

### Use tmux panes

With two registered tmux teammates `A` and `B` in one session and pane delivery enabled:

```sh
# In window A
ttt send B -- 'hello from A'
# queued T20260902-1.1 -> B

# Window B receives a pasted notice line:
# ttt: 1 new from A(1); 1 unread. Run: ttt read (none left means already read)

# In window B
ttt read
# T20260902-1 · A T20260902-1.1 · 17:33 (20s ago) · reply needed
# hello from A
# open: T20260902-1 (A)
ttt thread T20260902-1.1 reply -- 'on it'

# In window A
ttt thread T20260902-1   # newest message with receipts; --full for all
```

Triage a busy mailbox without marking messages read:

```sh
ttt read --headers-only  # headers and one-line previews; stays unread
ttt read --count         # unread number only
```

To start a new harness in tmux and wait until its prompt is ready:

```sh
ttt tmux create --window REVIEWER --harness claude --cwd ~/proj
# created REVIEWER @12 pane %31 (claude, ready after 2.1s)
ttt send REVIEWER --wait -- 'Review src/wait.ts for lost-wakeup bugs and reply with findings.'
```

See [Tmux guide](./tmux.md) for profiles, layouts, and pane workflows.

## Shell quoting

Always shell-quote message bodies and thread names as single arguments. `--` ends CLI option parsing, not shell parsing.

- Prefer single quotes so `$` and backticks are not expanded.
- Escape apostrophes as `'"'"'`: `ttt send B -- 'It'"'"'s done; tests passed'`.
- For multi-line or complex bodies, use `--file PATH` or a quoted heredoc:

```sh
ttt send PLANNER <<'MESSAGE'
It's done; tests passed. Literal $variables and `backticks` stay text.
MESSAGE
```

## Daemon lifecycle

`ttt daemon start`, `status`, `stop`, and `restart` manage the shared SQLite owner for the selected `TTT_HOME`. `ttt --daemon` runs it in the foreground.

- `status` and `stop` never start the daemon and do not require tmux.
- `start` and `restart` load and validate runtime config (`config.jsonc` before `config.json`). The daemon keeps that validated snapshot in memory until the next restart.
- `restart` validates the new config before stopping the running daemon; if validation fails, the existing daemon stays up.
- A pending restore, nonempty legacy boards without an initialized store, or an unsupported store leaves a control-only owner with an explicit unavailable reason. Startup does not import or alter legacy boards.
- `stop` targets the observed daemon instance and waits for positive ownership-release confirmation. An unreachable or incompatible owner is reported, never killed from a PID file.
- The daemon log lives at `<TTT_HOME>/logs/daemon.log`.

The daemon transport serves versioned mailbox operations and observations over SQLite schema 10 (19 tables). See [Architecture](../architecture/index.md) and [Database reference](../reference/database.md) for internals.

## Store backup and restore

Stop the daemon before running backup or restore. These commands hold the ownership lock and exit `4` while a daemon runs:

```sh
ttt daemon stop
ttt db backup PATH        # PATH must not exist; writes ttt.sqlite, then manifest.json last
ttt db restore PATH       # verifies the manifest, installs the copy with a new incarnation
ttt db restore --resume   # resolves an interrupted restore from its record
```

- Backup copies a consistent snapshot, including committed WAL contents.
- Restore refuses incomplete directories without `manifest.json`, and refuses size, digest, format, or incarnation mismatches.
- Restore never touches `run/owner.db` or pending recovery envelopes.
- The replaced store stays beside the new one as `ttt.sqlite.before-restore-<id>`. Delete it manually when no longer needed.
- Envelopes from the old incarnation cannot run against the restored store.
- An interrupted restore leaves `recovery/restore.json`; the daemon refuses intake with `RESTORE_REQUIRED` until `ttt db restore --resume` completes or rolls back.

## Durable recovery

`ttt recover` inspects and retries immutable SQLite request envelopes under `<TTT_HOME>/recovery/<incarnation>/<request-id>.json`:

```sh
ttt recover list --max 50
ttt recover show REQUEST_ID
ttt recover retry REQUEST_ID --incarnation INCARNATION_ID
```

- `list` reads local files only and never starts the daemon.
- `show` inspects an already reachable daemon without starting one or changing receipts. Missing server results do not prove an earlier request never committed.
- `retry` requires the original validated local envelope, keeps its exact input and key, and may start the daemon. It accepts no replacement body, target, or acting identity.
- Output uses JSON records, with optional body-chunk records before the final validated result. Chunks alone do not prove complete output.
- Exit `3` reports an unresolved outcome, output failure, or local cleanup failure. `retry` exits `4` when the daemon is unavailable or incompatible before dispatch.
- `list` and `show` never remove records. Successful `retry` removes reconciled envelopes only after complete output.

## Legacy migration

To import a v0.2.0 `~/.ttt/boards` JSON tree into the SQLite store, stop the daemon first:

```sh
ttt migrate --dry-run
ttt migrate --backup --cleanup
```

`--dry-run` writes nothing. `--force` rebuilds a guarded destination. `--backup` writes a verified archive before deletion. `--cleanup` deletes old sources only after a verified import.

## Docker verification

Run the containerized test suite and harness verification lab without host Node or tmux installs:

```sh
TMUX_VERSION=3.4 docker compose run --build --rm test   # CI matrix: tmux 3.2, 3.4, 3.8
docker compose run --build --rm verify                  # local harness lab (needs model access)
docker compose up -d dev                                # checkout mounted at /workspace
```

See [Contributing](../contributing/index.md) for credential routes and lab options.

## Settings

Runtime configuration lives in `~/.ttt/config.jsonc` (or `config.json`). Run `ttt config show` to inspect active or disk settings, and `ttt config validate` to validate changes before restarting the daemon. See the generated [Configuration reference](../reference/config.md) for every key, bound, and default.

## Next steps

- Learn the messaging model in [Core concepts](./concepts.md).
- Configure optional terminal orchestration in [Tmux guide](./tmux.md).
- Connect programmatically with [SDK and remote access](./sdk-and-remote.md).
- Look up exact flags in the [CLI reference](../reference/cli.md).

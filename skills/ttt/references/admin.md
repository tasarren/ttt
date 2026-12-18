# ttt admin: setup, daemon, config, remote, store

Load this only for install, configuration or recovery work. Daily mail needs none of it.
These commands change shared state: run them only when the owner asks, and report exact output.

## Setup

- `ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]`: install or remove TTT hooks or plugin
  entries. No harness: every installed one. User scope by default; `--project` writes into the current git checkout.
- `ttt tmux doctor` reports a skill copy whose `version:` differs from the binary.

## Daemon

- One daemon owns the store: `ttt daemon start|status|stop|restart`; `ttt --daemon` runs it in the foreground.
- Commands start it when needed. Do not kill its process, delete its socket or open `ttt.sqlite` yourself.

## Config

- `~/.ttt/config.jsonc` (or `config.json`). The daemon reads it once at start.
- `ttt config show` prints the active settings; `ttt config validate` checks the file on disk.
- `ttt daemon restart` validates the file first, then applies it. A bad file keeps the old daemon running.
- `tmux.enabled`: `true`, `false` or `"auto"` (default). `wake.enabled` turns native chat wake on or off.

## Remote transport

- Optional WebSocket listener in config: `remote.enabled`, `remote.host` (default `127.0.0.1`), `remote.port`,
  `remote.token` (required when enabled), optional `remote.tls.cert` and `remote.tls.key` for `wss`.
- Clients set `TTT_REMOTE_URL` (`ws://` or `wss://`) and `TTT_REMOTE_TOKEN`; the token is sent as a Bearer header.
- Never print, commit or send the token in mail. Bind beyond localhost only behind TLS or a trusted proxy.

## Store and recovery

- `ttt recover list|show|retry`: saved requests whose result is unknown. `retry` resends the exact saved request.
- `ttt db backup PATH`, `ttt db restore PATH`, `ttt db restore --resume`: verified store backup and restore.
- `ttt migrate [--dry-run] [--force] [--cleanup] [--backup]`: import old JSON boards. Start with `--dry-run`.
- Restore, `migrate --force` and `--cleanup` replace or delete data. Confirm with the owner before you run them.

Exact syntax: `ttt help admin` and `ttt COMMAND --help`.

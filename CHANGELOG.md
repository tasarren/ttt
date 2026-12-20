# Changelog

User-facing history for `@tasarren/ttt`. Published dates come from GitHub/npm records.
The `0.2.2`, `0.2.3`, and `0.2.4` dates record local release preparation, pending publication.

## [Unreleased]

## [0.2.4] - 2026-12-20

### Added

- tmux is optional. `tmux.enabled` takes `true`, `false` or `"auto"` (the new default: on when `tmux` is on `PATH`).
  When off, nothing touches tmux, joined chats and mail work as before, and `ttt tmux ...` exits 2 with
  `tmux is disabled`. Outside tmux, pane labels, badges and stamps are skipped without error.
- Remote access: an optional `remote` config section starts a WebSocket listener (`host`, `port`, required `token`,
  optional `tls.cert`/`tls.key` for `wss`). Clients connect with `TTT_REMOTE_URL` and `TTT_REMOTE_TOKEN`
  (Bearer auth). Without native TLS, keep it on loopback or behind a TLS proxy such as Traefik or Nginx.
- The daemon publishes 15 domain-pure JSON events (`daemon.started`, `daemon.stopping`, `daemon.mail.{sent,read,acked,cancelled}`,
  `daemon.thread.updated`, `daemon.session.{created,renamed}`, `daemon.teammate.{joined,renamed,left}`,
  `daemon.binding.released`, `daemon.delivery.{attempted,completed}`) to `subscribe` clients over either transport,
  optionally filtered by type, with no secrets, routes, or pane details.
- `ttt tmux quiet [--off]` marks `@ttt_gui` on the active pane to suppress paste notifications (replaces `ttt read --gui`).
- `ttt tmux create-session NAME [--layout L] [--profile P] [--cwd DIR]` creates and binds a tmux session (replaces `ttt session create --tmux`).
- Library subpaths for other Node programs: `@tasarren/ttt/client` (daemon client, transports, `subscribe` — zero `commander` and zero `zod`),
  `@tasarren/ttt/events` (`EventBus`, envelope types) and `@tasarren/ttt/core` (shared types and contracts; zero `commander` and zero `zod` in root barrel).
- The `ttt` skill follows the Agent Skills layout: a short `SKILL.md` for daily mail and guardrails, with
  `references/tmux.md` and `references/admin.md` loaded only when needed.
- Categorized documentation under `docs/` (`guide/`, `architecture/` with Mermaid diagrams, `reference/`,
  and `contributing/`) with VitePress-ready YAML frontmatter, plus automated reference generators
  (`pnpm run docs:gen` / `pnpm run docs:check`) covering CLI commands, Zod config schemas (`config.schema.json`),
  EventBus events, Drizzle database schema, package DAG, and TypeDoc public API docs (`docs/reference/api/`).

### Changed

- `README.md` is now a concise, human-focused overview linking into `docs/`; deep guides live in `docs/guide/`,
  architecture in `docs/architecture/`, generated references in `docs/reference/`, and contributor docs in
  `docs/contributing/`. Legacy flat `docs/*.md` files are retired, and the package tarball ships
  `docs/guide/limitations.md`.

- `tmux.enabled` defaults to `"auto"` instead of `true`.
- Module config sections (`tmux`, `harnesses`) use plugin-style static `configParsers` registered at composition roots, returning strictly JSON-serializable data so `config show` and `config validate` always validate them even when tmux is disabled.
- `ttt session` now manages board sessions only (`create`, `rename`, `list`); `ttt session create --tmux` is replaced by `ttt tmux create-session`.
- `--fyi` replaces `--no-reply` for FYI-only messages that do not wake an idle chat.
- `ttt read --gui` is replaced by `ttt tmux quiet [--off]`.
- The source is split into ten internal packages (adding `@ttt/cli-kit`); the published package and the `ttt` command are unchanged.
- Command-line parsing uses `commander`. Unknown options and missing values exit 2 as before; error wording may differ.
- `config.schema.json` describes the `remote` section and matches the daemon's checks: `remote.token` is required
  when `remote.enabled` is true, and `remote.tls` needs both `cert` and `key`.

- Short IDs: thread `T20261217-4` (UTC day, counter across the home), message `T20261217-4.3`. All output shows
  them; every command also takes the old `ttt-...` IDs. Existing threads and messages get theirs on upgrade.
- `ttt read`, wait results and `ttt thread` print one header per message,
  `T20261217-4 cache work · Senior T20261217-4.3 · 23:37 (47s ago) · reply needed`, then the body, with `---`
  between messages. Gone: the count line, `[1/2]`, the per-message reply command and `0 unread messages remain`.
  The `open:` line shows thread names and is printed only when it changed since your last read.
- `ttt thread` gains verbs: `thread new NAME --with A,B [--to A] -- MSG`, `thread T.M reply [--all | --to A,B]`,
  `thread T send [--to A,B]`, `thread T add NAME`; `--name` is an alias of `--title`.
- A plain `ttt send` posts to your newest open unnamed thread with exactly the same participants instead of
  opening a new thread each time.
- Threads close by themselves after 24 hours with no message and no owed reply. A thread holding one no-reply
  message is not listed as open.

- A chat wake (OpenCode, Codex, Antigravity, and the Claude `--wake` hook) carries a batch of due unread mail, formatted like `ttt read`, and marks it read. Large bodies may appear as
  pointers to the thread. Pane pastes stay one line.
- Normal FYI (`--fyi`) mail does not wake or paste by itself; it can ride along with another wake.
  `--urgent` can still wake the chat. FYI mail raises no sender warning.
- Reply-needed mail wakes after a fixed quiet window (10 s after the newest message, at most 60 s after the first);
  urgent mail still wakes at once. `notifySeconds`, `notifyOverrides`, `notifyCooldownSeconds` and
  `notifyCooldownOverrides` are ignored; `ttt config validate` names them.
- The OpenCode per-request notice and the Antigravity `PreInvocation` notice show mail only while urgent mail is
  unread; agy's `Stop` hook continues a turn only for urgent or reply-needed mail.
- Queued OpenCode wakes are no longer withdrawn.
- `config.schema.json` ships with the package. Copy it beside `config.jsonc` and add
  `"$schema": "./config.schema.json"` for offline editor hints and validation.
- The OpenCode plugin keeps the system prompt stable: it holds one `ttt: joined as SESSION:NAME` line, and unread notices go at the end of the messages. Changing mail no longer invalidates the provider's
  prompt cache. Rerun `ttt setup opencode` to refresh the installed plugin copy.
- `ttt thread ID` shows earlier messages as one header line each and only the newest message in full;
  `--full` shows the old complete output.
- The `ttt` skill tells agents what a context compression summary must keep and how to recover.
- The `ttt` skill tells agents to finish the current step before one batched `ttt read`, and to batch sends.
- Inside tmux, pane borders read `15 | opencode | Senior @ chat title` for the chat shown in the pane and `15 | -`
  otherwise. Join, chat start or switch and OpenCode renames update it; a quit or crash clears it. Prompt hooks still
  make no tmux call. Rerun `ttt setup` for the new hooks. A plain `tmux new` session works too: the labelled pane gets the border
  format and the window's border line turns on when it is off.
- A resumed chat rejoins its old teammate by itself (Claude and Codex `SessionStart`, the OpenCode TUI showing a
  session) unless another chat holds that teammate. `ttt setup codex` adds a `SessionStart` hook;
  the OpenCode plugin gains a TUI part.
- A resumed Antigravity chat rejoins its old teammate at its first model call (agy has no resume hook).
- Teammates are `online`, `offline` (chat ended without `ttt leave`) or `left` (`ttt leave`); `ttt teammate list`
  shows a STATUS column. Only an `offline` teammate rejoins by itself, from its newest chat, at chat start or the
  next prompt hook; a `left` one needs `ttt join`. A chat outside ttt costs one lookup, then its hooks return
  without a daemon call. Schema 10.
- Prompt hooks say nothing to a chat that has not joined: the per-prompt `ttt: this <harness> chat has not joined a
  teammate` reminder is gone. Agents join when their instructions or the owner ask them to.

- The README leads with cross-harness orchestration, adds a quick start without tmux, and restores
  the Ko-fi badge.
- The `ttt` skill separates harness chats from tmux operations, documents pane input and explicit
  Enter, explains how to leave with an optional handoff, and provides a manual project `AGENTS.md` template.
- Package is built and packed from the repository root.
- `docker compose run --rm test` runs the suite in CI's container; `docker compose run --rm verify` drives
  real harness TUIs against the packed CLI. Optional lab variables (`TTT_LAB_HARNESSES`, `TTT_LAB_PROXY_URL`,
  `TTT_LAB_PROXY_KEY`, `TTT_LAB_MODEL_*`) are listed in `docker/lab.env.example`; harness sign-in files attach as Compose
  secrets from the ignored `docker/secrets/`.
- The daemon alone now loads and validates `config.jsonc`/`config.json` at startup and serves its active
  in-memory snapshot to CLI commands until `ttt daemon restart`. Editing or corrupting the file on disk no
  longer disrupts active commands, and `ttt daemon restart` validates the file before stopping the running
  daemon so invalid edits leave the current daemon running. `ttt config show` reports active settings when
  running (`source: "active"`) and disk values when stopped (`source: "disk"`); `ttt config validate` checks
  the disk file without applying it or leaving a daemon running.
- Delivery now rechecks each claimed batch right before external wake and after tmux quiet wait, dropping
  read/cancelled/superseded/expired work, releasing live-wait-covered work without retry penalty, and
  rebuilding partial summaries from still-eligible mail.
- OpenCode queued normal-wake withdrawal now checks expiry directly (without waiting for settlement) and
  persists minimal, secret-free withdrawal metadata in SQLite (schema 9, bounded by 24 h TTL, 128-row cap,
  and 5 withdrawal retries) so queued wakes can still be withdrawn after a daemon restart.
- Antigravity busy skips now clear pending delivery work without marking `notified_at`, and the Antigravity
  hook clears its `.last` dedup hash when no eligible mail remains so unread mail hidden by a temporary wait
  becomes visible again once the wait ends.
- Added independent `notifyCooldownSeconds` (default `20`) and `notifyCooldownOverrides` (default `{}`)
  beside `notifySeconds`/`notifyOverrides`: normal delivery schedules at the latest of batch delay, retry
  due time, and per-recipient-ID cooldown end; `0` disables only cooldown; urgent mail, refusals, retries,
  GUI drops, and Antigravity busy skips never advance cooldown; rebinding preserves the clock and daemon
  restart clears it.
- Added a best-effort, receipt-neutral sender hint on stderr for fresh normal `ttt send`/`broadcast` when
  the sender already has unread, unexpired mail to an overlapping recipient in an open thread (never emitted
  for `reply`, `--urgent`, `--replace`, unregistered callers, or replays; stdout and retained results stay
  unchanged). Prepared prerelease candidate `0.2.4-rc.1`.

### Removed

- `ttt ack` and `ttt ack --all`: no-reply mail is settled once read.
- Top-level `ttt reply` (prints a usage error naming `ttt thread ID.M reply`), `send --replace KEY`,
  `cancel --replace KEY`, `send --subject` (use `thread new`) and the open-thread hint after `ttt send`.

### Fixed

- On tmux 3.2, `ttt tmux create` readiness and `ttt tmux wait` now match patterns ending in `$`. tmux 3.2
  pads joined captured lines with trailing spaces, so a harness ready line such as `^ready$` never matched.
  Matching and the line `wait` prints now drop trailing ASCII spaces; `ttt tmux capture` output is unchanged.
- Codex native wake reaches a thread whose TUI closed: TTT resumes the unloaded thread over the shared app-server and
  starts a turn, where `codex queue` waited for the chat to open again and urgent `turn/start` failed with
  `thread not found`. Idle threads get a turn for normal mail too; busy threads still queue normal mail.

## [0.2.4] - 2026-11-24

### Added

- Native wake can start a turn in a joined, idle chat without a pane paste or a pending `ttt read --wait`.
  Verified with OpenCode 2.2.7 (shared service), Codex 0.167.2 (shared app-server daemon), and Claude Code
  2.1.322 (wake hooks in a trusted workspace). See [Native wake](README.md#native-wake) for setup and limits.
- For normal mail, the daemon asks joined OpenCode and Codex chats with a stored wake route to queue
  a notice. For `--urgent` mail, it asks OpenCode to steer and calls Codex `turn/start` to start or
  steer a turn. Wake notices have no message subject or body.
- Codex requires its shared app-server control socket for both modes. `--no-daemon` is not supported.
  If `turn/start` fails while the wake attempt is still active, the daemon logs
  `ttt: codex turn/start failed (REASON); queueing the urgent wake` and tries `codex queue`. A queued
  notice for an unloaded thread waits for the thread to open again. TTT does not resume it.
- `ttt setup claude` adds `ttt hook claude --watch` on `SessionStart` and `ttt hook claude --wake`
  on `FileChanged` with `asyncRewake: true`, and a `SessionEnd` hook that ends only the chat binding.
  If you already installed the prompt hook, rerun setup in the same scope to add the new hooks.
- Claude Code uses the same trigger for normal and urgent mail, with no request to steer. The daemon
  accepts the attempt only if the hook writes a new `<trigger>.fired` file within 10 seconds.
  If confirmation times out, the refusal reason is `the Claude wake hook did not confirm`.
- If a message sent to another teammate stays unread and unexpired for at least `wake.warnSeconds`
  without an accepted wake or pane paste, the sender can see
  `ttt: could not wake NAME for MESSAGE_ID; it waits for NAME's next prompt`.
  TTT shows at most one warning per message and recipient, in the sender's prompt notice or `ttt read`
  (including `--headers-only`). Cross-session names use `SESSION:NAME`. `ttt read --count` and
  `ttt hook claude --wake` omit warnings. A warning creates no message and does not mark mail read.
- `wake.warnSeconds` accepts integers from 10 to 86,400 and defaults to 300 seconds. Set `wake.enabled`
  to `false` to disable native wake and sender warnings without disabling pane delivery or prompt hooks.
  `wake.enabled` defaults to `true`.
- Antigravity CLI (`agy`) chats can join: `ttt join` reads `ANTIGRAVITY_CONVERSATION_ID`, and
  `ttt setup antigravity` installs `PreInvocation` and `Stop` hooks. A new unread notice arrives once as a
  system message at the next model call, also mid-turn, and `Stop` continues an ending turn once with it.
  To upgrade an earlier `PreInvocation`-only setup, rerun `ttt setup antigravity`.
  When agy runs inside another harness's shell, `ttt` picks the Antigravity chat. The daemon wakes an idle
  Antigravity chat, and steers a busy one with urgent mail, through `agentapi send-message`; the agy server
  address and token stay in a 0600 file under `<TTT_HOME>/wake`. The daemon ends a closed agy chat's binding
  when its presence lock is free.
- `ttt join` titles the chat `NAME-DDMMYY_HHMM`, keeping an existing title after the stamp, in
  OpenCode, Codex (shared app-server), Antigravity and Claude Code (at the next prompt, through the
  `UserPromptSubmit` hook). A rejoin leaves a `NAME-` title alone. Failures are silent.
- `ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]` shows a desktop
  notification for the human owner through `notify-send` (Linux). It stores no message. New teammate
  and session names cannot be `owner`.
- `ttt session create [--name NAME] [--tmux [--layout L] [--profile P] [--cwd DIR]]`,
  `ttt session rename [OLD] NEW` and `ttt session list`. `--tmux` also creates and binds the tmux
  session, also for a session that exists only on the board. Rename also renames the session record,
  the layouts' source session and the bound tmux session.
- `ttt join` from a pane of the joined session binds that tmux session to it.
- `ttt teammate list [--session S | --all] [--offline] [--json]`: `NAME  HARNESS  WINDOW` per teammate; `-`
  for no joined chat or no live pane. It needs no join, so an owner shell can list too.
- `ttt leave [--handoff PATH]` ends the teammate's chat and pane bindings and clears the pane stamp.
  The next join that binds the teammate prints `handoff: PATH` once. Store schema 8 adds the handoff
  path and a boot ID per chat binding.
- A plain `ttt join` takes a teammate whose chat joined before the last reboot.

### Changed

- On start, the daemon upgrades older stores to schema 8 (which also allows the `antigravity` binding
  kind) and preserves mail and chat bindings. `ttt join` saves wake route addresses, not credentials.
  From an existing chat, run `ttt join SESSION --name NAME` with its current session and teammate name
  to save its wake route.
- OpenCode `--standalone`, `--server`, and a disabled service are outside native wake support.
  If no OpenCode service registration serves the chat, `ttt join` can still join it and prints
  `no OpenCode service registration serves this chat; it gets no native wake`.
- When `ttt join --replace` replaces a Claude Code chat, it removes that chat's trigger and `.fired` files.
- `ttt setup claude --remove` removes the TTT hooks from the selected settings file. It also
  deletes `<TTT_HOME>/wake/`, even during project-scoped removal or when no settings change.
- If a wake route accepts the notice, the daemon skips the pane paste. If the route is missing or refuses,
  the daemon tries an eligible bound pane when tmux delivery is enabled. It logs a refusal as
  `ttt: wake for NAME refused: REASON`. Neither a wake nor a paste marks mail read. Without either,
  an active prompt hook or plugin can still show unread mail on the next prompt.
- `ttt teammate list` and `ttt send --all` cover only teammates with an active pane or chat binding,
  so names imported with no seat no longer clutter the roster. `ttt teammate list --offline` lists them;
  `ttt send NAME` still queues mail for them. History is kept.
- `ttt send --all` reaches every teammate of the session, chat-only teammates included.
- `ttt setup` with no harness sets up every installed harness (its user config folder exists) and
  prints `skipped NAME: not installed` for the rest. `ttt setup --project` with no harness sets up all
  four. `--project` now writes at the top folder of the current git checkout (a worktree's
  own), from any folder in it.
- `ttt join` and `ttt tmux` verbs without a session use the project: the main checkout's folder name
  (worktrees share it), else the current folder's, with other characters as `-`. `/`, `$HOME` and
  names with no letter or digit get `dir-` and a path hash. The argument, `TMUX_PANE` and a joined chat
  still come first. Outside tmux, join no longer needs `SESSION`.
- `ttt join` prints only `joined as SESSION:NAME` or `already joined as SESSION:NAME`: no teammate ID,
  chat ID or `pane not moved` line. A new shell chat still gets `export TTT_CHAT=...` first.
- `ttt leave --handoff PATH` prints `left SESSION:NAME (handoff PATH)`.
- Commands run outside tmux no longer print `ttt: badge sync skipped: ...` when the session has no tmux
  session. Other badge failures still print it.
- Removed commands now fail with `unknown command` or `unknown tmux verb` (exit 2), with no "moved"
  hints. See Removed for the replacements.
- `ttt help` lists agent and tmux commands; `ttt help admin` lists setup, daemon, config, recover, db
  and migrate.
- Mail from another session names its sender and recipients `SESSION:NAME` in `ttt read`, `ttt thread`
  and wait output. Before, they showed the bare name.
- The release checks no longer download or run the published v0.2.0 package; `ttt migrate` still imports
  a v0.2.0 `boards/` tree. `TTT_TARBALL=path.tgz` proves an existing `pnpm pack` output instead of
  packing again.

### Removed

- `ttt broadcast A B` and `ttt broadcast --all`: use `ttt send A B` and `ttt send --all`.
- `ttt inbox`, `ttt inbox --count` and `ttt inbox --detail`: use `ttt read --count` (unread number;
  sender warnings on stderr) and `ttt read --headers-only`.
- `ttt status ID`: `ttt thread ID` now lists each recipient's receipt under every message.
- `ttt rename NEW` and `ttt whoami --rename NEW`: use `ttt teammate rename NEW`.
- The `ttt TARGET -- MESSAGE` shorthand: use `ttt send TARGET -- MESSAGE`.
- Global `--session`, `--from` and `--as`: tmux verbs take `--session S` after the verb.
- `ttt tmux setup`: use `ttt tmux restore LAYOUT`. `ttt tmux windows` and `ttt tmux panes`: use
  `ttt tmux tree`. `ttt tmux layouts`: use `ttt tmux layout list`. `ttt tmux interrupt NAME`: use
  `ttt tmux press NAME C-c`. `ttt tmux popup` and `ttt tmux flash` have no replacement.
- The private `@ttt/ui` package (`packages/ui-lib`), its Histoire stories, the UI contract schema and
  the old webapp hand-off doc. `pnpm run check` no longer builds stories.
- The JSON `Board` class as runtime code. Only tests build legacy `boards/` trees now.
- The tmux control-mode client (`ControlClient`), the identity and durable-wait clients and the CLI
  layout file store. They had no callers.
- The published v0.2.0 tarball as an input of the release checks.

### Fixed

- The daemon releases the tmux binding of a closed pane within 30 seconds, also when no mail is due.
  The teammate keeps its mail and chat binding.
- `ttt setup opencode` no longer points OpenCode at the installed package, whose path changes on every
  upgrade and then stops OpenCode from starting. The entry now names a copy at `<TTT_HOME>/opencode-plugin`,
  and rerunning setup replaces entries from earlier setups instead of adding a second one.
- OpenCode chats no longer wake for mail they already read. A queued wake waits in the chat until its
  turn ends, often after the agent read the mail itself; the daemon now withdraws a queued wake once all
  its mail is read. Normal notices also end `(none left means already read)`.
- A closed pane no longer holds its teammate's name. The next pane that claims the name reuses the
  teammate and its mail instead of becoming `NAME-1`, and the daemon releases a pane binding once it
  verifies the pane or its tmux server is gone (`ttt: released NAME's closed pane %N` in the log).
- `ttt join --name NAME --replace` inside a pane of the session now moves that pane to `NAME` and
  restamps it, so pane mail, the tab and the border follow the joined teammate.
- `ttt join` and `ttt tmux` no longer read the process tree. Under OpenCode `serve --service` every agent
  command is a child of the service, so the tree named the pane the service started in: a plain
  `ttt join --name NAME --replace` joined (and read) a same-named teammate in another session, and
  `ttt tmux create` opened windows there. Pane identity now comes from `TMUX_PANE` only; a joined chat's
  session wins for `ttt tmux`, and join refuses a `TMUX_PANE` in another session without `SESSION`.
- `pnpm pack` at the checkout root packs the CLI as `tasarren-ttt-VERSION.tgz` instead of the private
  workspace `ttt-workspace-0.1.0.tgz`.

## [0.2.3] - 2026-11-23

### Added

- `ttt join [SESSION] [--name NAME] [--replace] [--harness claude|codex|opencode]` makes a Claude Code,
  Codex or OpenCode v2 chat a teammate, bound to its chat ID, inside or outside tmux. The session defaults
  to your tmux session. Without `--name` the teammate is named from the harness and a short chat ID, such
  as `codex-01a2`. A teammate held by another chat gives `IDENTITY_CONFLICT`; `--replace` moves it and
  its mail stays. Join never takes or changes a pane binding.
- A plain shell with no chat ID can join: it gets a new `TTT_CHAT` ID and join prints
  `export TTT_CHAT=<id>` for `eval`.
- `ttt setup claude|codex|opencode [--project] [--remove]` installs or removes only the TTT prompt hook.
  The OpenCode v2 plugin ships in the package.
- `ttt hook claude|codex|opencode` runs before each prompt. For a joined chat it prints one bounded unread
  notice: names, counts and IDs only, never a subject or body. For an unjoined chat it prints
  `ttt: this <harness> chat has not joined a teammate. Run: ttt join [SESSION] --name NAME`. It never
  changes receipts and always exits 0.
- `ttt --version` prints the package version and exits 0. It needs no tmux pane or joined chat.

### Changed

- A chat ID decides the caller. A joined chat is its teammate; an unjoined chat exits 2 with the
  `ttt join` error, also inside a registered pane. Only callers with no chat ID use the pane.
- `ttt rename NEW` from a joined chat also updates the teammate's live pane on this tmux server: the pane
  stamp, and the window when it carries the old name. With no live pane it prints
  `# no live tmux pane to update` and exits 0. A teammate still renames only itself.
- `ttt tmux restore NAME --name SESSION` replaces `--as SESSION`.
- The daemon upgrades a v0.2.2 store in place on start to schema 4: runtime bindings accept `claude`,
  `codex`, `opencode` and `shell` kinds, with one active pane and one active chat per teammate. Every row
  is kept, and v0.2.2 backups still restore.
- `ttt ack` no longer drops an answer: on an unanswered reply-expected message, `ttt ack ID -- NOTE`
  sends NOTE as the in-thread reply, then acks and warns to use `ttt reply`; without a note it exits 1
  and leaves the receipt unchanged. `ttt ack --all` skips such messages, lists each with its
  `ttt reply` command, and exits 1.

### Removed

- `--as` is removed from every command. The global `--as` and `--from` give a usage error that points to
  `ttt join`. Cross-session sends keep `SESSION:NAME` targets.

### Fixed

- Outside tmux with no pane, the "cannot tell which tmux pane" error points to `ttt join` instead of
  the removed `--from`.

## [0.2.2] - 2026-11-11

### Changed

- The daemon upgrades a v0.2.1 store in place on start: threads gain an open/closed state and their root
  sender, teammates gain a previous-name slot. Every row is kept, and v0.2.1 backups still restore.
- `ttt whoami` and `ttt inbox` register an unbound pane without writing a message, cancel or receipt row.
- `ttt rename NEWNAME` (alias `ttt whoami --rename NEWNAME`) renames yourself and your window. ID, mail and
  threads stay. The previous name stays reserved: sending to it fails `RENAMED` with the current name and
  ID. Taking a current or previous name of another teammate fails `IDENTITY_CONFLICT`. Unknown-teammate
  errors add `names may have changed: run ttt tmux tree`.

### Fixed

- `ttt tmux create` registers the new window or pane right away, so mail sent to it arrives before it
  runs any ttt command. A failed registration keeps the pane and names it.

### Added

- `ttt threads` lists a session's threads, newest activity first, with state, counts, original poster
  and participants. Filters: `--state open|closed|stale`, `--with NAME`, `--op NAME`. New setting
  `staleMinutes` (default 15, `0` disables) sets when a quiet thread is stale.
- `ttt thread ID --title TEXT`, `--close` and `--reopen` let any participant title, close or reopen a
  thread; other teammates fail `NOT_PARTICIPANT`. A plain reply to a closed thread fails `THREAD_CLOSED`;
  `ttt reply ID --reopen` reopens and replies in one step. An untitled thread shows its first body line.
- `ttt tmux create ... --standalone` creates a window or pane with no teammate, no stamp and no
  registration. It is never a mail target and refuses `--harness`.

### Removed

- `ttt tmux rename` exits 2 with guidance: use `ttt rename` for yourself and `tmux rename-window` for
  agent-less windows.

## [0.2.1] - 2026-11-11

### Added

- `ttt db backup PATH`, `ttt db restore PATH` and `ttt db restore --resume` for the SQLite store while the
  daemon is stopped. Backups carry a verified manifest. Restore installs a new incarnation, keeps the
  replaced store, preserves `run/owner.db` and pending envelopes, and blocks daemon intake until an
  interrupted restore is resumed.
- Durable local request envelopes and `recover list`, `recover show` and exact `recover retry` commands.
  List/show do not start the daemon or consume mail. Failed output preserves recovery evidence.
- `ttt migrate [--dry-run] [--force] [--cleanup] [--backup]`: atomic offline import of the v0.2.0
  `boards/` tree into the SQLite store, with unchanged sources and provenance. `--force` rebuilds only
  when no newer protected write exists. Supported legacy settings copy only to an absent new config.
  `--cleanup` deletes sources only with consent; `--backup` writes a verified ZIP first.
- Versioned daemon transport with bounded queues, fair admission, exact replay and validated body streams.
- Waits keep their original deadline and expectation across reconnect; one live claimant per wait,
  idle ramp and cap, and `MUTUAL_WAIT` refusal for two crossing reply waits.
- Daemon-owned notice delivery: receipt-neutral notice lookup and tmux pastes that keep the original
  batch time and retry without marking mail read.
- `ttt tmux layout import/export` and `ttt tmux record import/export` move layouts and saved session
  records into the application store with revision checks.
- Local read-only `config show` and `config validate` commands. They validate the selected config without
  starting a daemon, using tmux, creating a missing home or rewriting files. Their help works with invalid config.
- Shared SQLite-owner lifecycle commands: `daemon start`, `status`, `stop`, `restart`, and foreground
  `--daemon`. Startup uses canonical-home ownership and a temporary guardian; instance-targeted control
  remains available when the application store cannot be opened.

### Changed

- Message, read, wait, ack, cancel and status commands now run through the shared daemon and SQLite
  store. `--as SESSION:TEAMMATE` selects an existing teammate and replaces the old global
  `--session`/`--from` actor overrides. `_notify`, `prune` and `ttt web` are retired with guidance;
  notices are delivered by the daemon.
- No main agent per window: every agent is a registered pane with its own name. A window name with no
  registered agent is an unknown target for messages and `ttt tmux` verbs. An unstamped pane's default
  name is the window name when free, else `WINDOW-N`. `broadcast --all` reaches every other agent.
  `ttt tmux windows` lists the agents in each window; `tree`, `panes` and `doctor` drop the
  unregistered stand-in; `ttt tmux rename` renames the window only.
- `ttt whoami` prints only `session:`, `name:`, `window:` and `pane:`, and like `ttt inbox` registers an
  unbound pane. `ttt status` shows `by NAME` (the acting teammate) and `expired` for unread mail past
  its TTL.

### Fixed

- The daemon settles unread mail past its TTL to `superseded` in batches of 100, without a client call.
- Every root command answers `--help` locally, before config, daemon or tmux. `SESSION:TEAMMATE` targets
  address another durable session, and replies keep that cross-session audience. `ttt migrate` lists
  untransferred legacy layouts and session records with their exact import commands.
- Refuse an ambiguous tmux caller: when a pane is linked into more than one session, `ttt` reports the
  conflict instead of choosing a session by focus, row order or readable label.
- Read configuration from `~/.ttt/config.jsonc` (or `config.json`); `config.jsonc` wins and a malformed
  one fails instead of falling back. `settings.jsonc`/`settings.json` are no longer read. `boardRoot` and
  `lock` are removed (boards live in `<TTT_HOME>/boards`). New `tmux.enabled` (default `true`): `false`
  refuses tmux-backed contexts before detection, registration or terminal effects. Numeric config rejects
  unsafe integers, overflowing pacing arithmetic and `readMax` above 1,000.
- Raise the Node.js minimum to 26.12.1 for the Foundation SQLite runtime.
- Package internal store code and generated schema resources alongside the single `ttt` executable;
  portable installations retain the complete package directory.

## [0.2.0] - 2026-10-16

Prepared locally; not yet published.

### Added

- `ttt create --window NAME|auto` and `ttt create --pane [NAME]`: registered shell,
  harness, or custom-command teammates; cwd, split sizing, generated names, and readiness checks.
- `ttt tmux setup`: named sessions, interactive setup wizard, agents profile, session records,
  and an `after-new-window` normalization hook.
- `ttt tmux doctor` and `ttt tmux tree`, including JSON output; `ttt panes` inventory with
  agent seats and JSON output. Doctor checks options, hooks, seats, harnesses, and skill installs.
- JSONC layouts: `setup --layout`, `save`, `restore`, and `layouts`; preserve nested tmux geometry,
  working directories, agent names, pane harnesses, helper titles, and recorded commands.
- Tmux controls: close windows or panes, rename, respawn, type, press, interrupt, screen-pattern
  wait, popup, and flash. Driving commands accept agent names, `WINDOW.N`, or pane IDs where supported.
- Blocking `--wait` on send, reply, broadcast, and read; timeouts, signal cleanup, mutual-wait
  refusal, and direct delivery without pasting into a waiting agent's pane.
- Empty `read --wait` calls ramp toward `wait.maxSeconds`; `wait.maxIdle` stops repeated idle
  waits. New mail resets the ramp. Explicit timeouts bypass the ramp.
- `ttt cancel MESSAGE_ID` and `ttt cancel --replace KEY`: retract the sender's unread messages,
  preserve history, and report recipients whose receipts cannot be cancelled.
- `read --gui` marks GUI-owned seats so batched and urgent notifications do not paste into
  a console without a reader; messages remain available through reads.
- Window unread badges via `@ttt_unread`, controlled by `tmux.badges`.
- Operator-declared harnesses with one default, per-pane harness metadata, and configurable
  readiness patterns. Shell teammates need no harness.
- Copyable agent skill included in the CLI tarball; generated CLI/skill version consistency check.
- Root changelog and versioned release roadmap; reusable scripts and ignored audit/scratch files.
- Shared local/CI Docker Compose verification with isolated tmux `3.2`, `3.4`, and `3.8` builds,
  checksum-verified sources, frozen dependencies, full workspace and packed CLI checks.
  Release staging depends on the same matrix; host installs and config mounts are unnecessary.

### Changed

- Pane ownership lives in tmux `@ttt_agent` stamps instead of board `state/panes.json`.
  Each pane can own a separate agent name; second panes get collision-safe `WINDOW-N` names.
- Unstamped windows remain reachable through their first pane. Hand-created scratch windows
  receive `W-N` names; `broadcast --all` skips scratch windows and reaches main agents only.
- `--urgent` now pastes a notification summary, not the message body. Reading still owns
  delivery of the body and the unread-to-read transition.
- Notification pastes wait for screen quiet; quiet waiting happens outside the mailbox lock.
- `create` and `tmux` have board-free command contexts and help that works without settings
  or a live tmux session. Setup accepts `--non-interactive`.
- Saved layouts use recorded commands or process-tree launch arguments; idle shells save as
  `null`, inferred commands carry source/warning information, and the saver process is excluded.
- ACK notes that answer a reply-expected message emit guidance to use `reply`; ACK still
  updates receipts only. Output examples quote message bodies for shell use.
- CI owns toolchain selection instead of exact local Node/pnpm pins.
- CI and release checks use Node `24.11.0` / pnpm `11.24.0`; release staging verifies the
  exact tag/commit, full workspace, tarball boundary, and packed CLI behavior first.

### Fixed

- Apply `pane-base-index` per window, including windows created after setup; user tmux config
  no longer masks inconsistent pane numbering in verification. Test first-pane history against
  actual tmux state because versions before 3.7 retain creation-time history limits.
- Keep tmux machine output in UTF-8 even under the C locale; tmux 3.2 otherwise replaces field
  separators with underscores, breaking inventory and session/window creation.
- Allow `ttt tmux doctor` on detached older tmux servers whose message log requires an attached
  client; other server errors still propagate.
- Expand home directories in pane borders through tmux's native `#{HOME}` format, avoiding
  tmux 3.4's escaped-dollar option values and false doctor mismatches.
- Read tmux 3.8 layouts through its native legacy control query without attaching a client;
  nested geometry stays compatible with existing saved layouts. Floating panes are refused
  because the legacy layout format cannot preserve them.
- Reject pastes to already-dead panes before allocating a buffer; tmux 3.2 can crash its server
  if `paste-buffer` reaches a dead pane. Real tests assert the server survives rejection.
- Await identity stamps before short-lived CLI commands exit.
- Preserve pane ownership and prevent a second pane from taking the main agent's name.
- Refuse renames that would orphan an existing mailbox or inherit another agent's old mailbox.
- Recheck mailbox state and wait presence before notification delivery; do not paste into
  agents already waiting for that message.
- Keep urgent message bodies unread until an explicit read; preserve notification fallback.
- Validate creation choices and name collisions before changing tmux; readiness timeouts leave
  the newly created teammate available for inspection.
- Quote setup-hook executable paths through tmux and shell parsing, preserving spaces,
  apostrophes, shell metacharacters, and literal tmux formats.
- Remove timing-dependent group-thread test assertions and clean up unread mail after failures.
- Restore published `engines.node: >=24.11.0` metadata and replace deleted CI runtime-file references.
- Update `brace-expansion` to `5.0.12`, `shell-quote` to `1.12.0`, and all `source-map-js` paths to
  `1.2.2`; keep a narrow override until Vue's compiler minimum excludes the vulnerable patch.
- Align live checks with summary-only urgent delivery and `whoami` identity output; cleanup
  closes only windows created by the check and preserves board history.

### Known tooling findings

- Histoire still depends on unpatched `braces` (`GHSA-vfj7-8cjw-p6xm`, high) and `sprintf-js`
  (`GHSA-hp3w-g68c-fv3c`, moderate). Neither enters the published CLI bundle. Story glob patterns
  are repository-controlled; the affected `sprintf-js` path belongs to js-yaml's CLI rather than
  Histoire's YAML library calls. Audit remains nonzero.

### Experimental checkout-only webapp

- Private Vue UI library with contract types, Histoire stories, and page previews.
- Localhost Hono/Vue SSR host with Pinia, routing, OpenAPI contract, and SSE invalidations.
- Board/thread/receipt views, agent waits, sessions, layouts, activity, projects, diagnostics,
  and settings; paged history and observational reads that do not change receipts or expiry.
- Live xterm panes through tmux control mode, input guards, session overview, pane text-size
  controls, and streams paused for collapsed/offscreen/hidden views.
- Terminal instances survive metadata refresh and geometry changes.
- Settings/layout JSONC editing preserves comments and checks ETags before atomic saves.
- Webapp and UI packages remain private. Neither is included in the published CLI artifact;
  browser workflow stabilization remains tracked in the release roadmap.

### Upgrade notes

1. Back up the configured `TTT_HOME` and any separately configured `boardRoot`; stop old notifier
   and wait processes before switching versions.
2. Run `ttt migrate --dry-run --all`, inspect the output, then run `ttt migrate --all`.
   Supply the normal `--session SESSION --from NAME` overrides when running outside tmux.
3. Schema v7 removes the obsolete pane registry. Run `ttt whoami` in agent panes to establish
   their live tmux seats. Messages and receipt history stay in place.
4. Scripts following intermediate `next` builds must replace `ttt tmux open`/`split` with
   `ttt create`. Those intermediate commands were never part of published `0.1.3`.
5. Consumers of receipt state must handle `cancelled`. Layouts from intermediate builds must
   put `harness` on panes, not windows. Update urgent-message expectations to summary-only.

Downgrade is not an inverse migration: restore the pre-upgrade data backup together with the old
binary if rollback is needed. A successful old-binary read does not establish downgrade compatibility.

## [0.1.3] - 2026-09-04

### Added

- `ttt whoami` reports session, window, pane, and identity-resolution method.
- Group replies via `reply --to thread`; thread output includes resolved topics and participants.
- Read/ACK actor attribution, including recovery overrides shown in message status.
- Agent-pane registration and routing so notifications and captures use the agent's pane rather
  than whichever pane happens to be active.

### Changed

- Identity detection walks process ancestry instead of trusting the active tmux window;
  overrides must select session and sender together.
- Capture removes TUI borders, spinners, and other chrome unless `--raw` is requested.
- Default notification batching shortened from 60 to 20 seconds.
- Thread and inbox output includes reply guidance and clearer partial-read summaries.

### Fixed

- Clean up stale pane bindings and temporary board files; preserve atomic sequence-ordered reads.
- Tighten capture validation and integration coverage for pane routing, duplicate names,
  group threads, and override auditing.

## [0.1.2] - 2026-09-04

### Fixed

- Make the published bundle installable: bundled workspace packages and `jsonc-parser` move
  to development dependencies; published runtime dependencies are empty.
- Fix shell quoting in the release tag/version guard.

### Changed

- Use npm staged publishing through the OIDC trusted publisher. CI uploads a stage;
  a maintainer approves publication separately.

## [0.1.1] - 2026-09-04

### Changed

- Version-only release attempt after `0.1.0`, recorded by PR #5 and npm publication history.
  No matching Git tag or GitHub release exists; the version is no longer retrievable from
  the registry as of 2026-10-16. Packaging correction followed in `0.1.2`.

## [0.1.0] - 2026-09-04

### Added

- Initial durable, file-backed messaging for teammates in one tmux session: send, shorthand
  addressing, broadcast, reply, read/peek/latest, ACK, inbox, status, and thread history.
- Per-recipient receipts, atomic writes, mailbox locks, sequence ordering, and honest
  queued/notified/read/acked status output.
- Batched notifications with heartbeat/retry handling and immediate urgent delivery.
- Non-destructive triage, batch ACK, compact timestamps, sender filters, and thread subjects.
- Replacement keys and expiring messages; prune with dry-run, thread indexes, unread indexes,
  and rerunnable schema migrations through v6.
- Window inventory with duplicate-name warnings; capture with line limits, substring filters,
  contextual matching, and raw output.
- Strict JSONC settings, per-window batching overrides, recovery identity overrides,
  and configurable board home and tmux timing.
- Self-contained ESM CLI bundle, copyable agent skill, agent prompt, and developer guide.
- Full workspace CI with real tmux tests; GitHub Release-gated OIDC publishing with
  detached-HEAD support. A bare tag push does not publish a package.

[Unreleased]: https://github.com/tasarren/ttt/compare/v0.2.3...next
[0.2.3]: https://github.com/tasarren/ttt/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/tasarren/ttt/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/tasarren/ttt/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/tasarren/ttt/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/tasarren/ttt/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tasarren/ttt/compare/25cd5a1...v0.1.2
[0.1.1]: https://github.com/tasarren/ttt/pull/5
[0.1.0]: https://github.com/tasarren/ttt/releases/tag/v0.1.0

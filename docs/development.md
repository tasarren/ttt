# Developing ttt

## Layout

Ten workspace packages form an acyclic graph. Arrows are package dependencies; nothing imports upward.

```
packages/
  events/         @ttt/events          typed in-process EventBus, JSON envelopes; no internal deps
  core/           @ttt/core            pure errors, constants, vocabularies, DTOs, event maps, contracts (0 commander, 0 zod in root barrel)  (events)
  cli-kit/        @ttt/cli-kit         Commander helpers and CommandDef/CommandScope/CliModule contracts  (core)
  engine/         @ttt/engine          SQLite/Drizzle store, schema, migrations/, backup/restore, JSON import  (core, events, cli-kit)
  board/          @ttt/board           mailbox, thread, identity, wait, notice/delivery and query operations  (core, events, engine)
  daemon-client/  @ttt/daemon-client   framing, Unix socket and WebSocket transports, recovery envelopes  (core, events)
  daemon/         @ttt/daemon          owner lock, guardian, workers, dispatch, scheduler, sweep, WS listener  (core, events, engine, board, cli-kit)
  harnesses/      @ttt/harnesses       per-harness folders (claude/codex/opencode/antigravity), wake, routes, titles, presets, setup, hook  (core, events, cli-kit)
  tmux/           @ttt/tmux            optional tmux module: adapter, verbs (incl. quiet, create-session), layouts, subscribers, binding provider  (core, events, cli-kit)
  cli/            @ttt/cli             the `ttt` bin: composition root, mail commands, thin cli-context  (all of the above)
```

Ownership rules:

- Modules meet only through `@ttt/core` contracts (`TttModule`, `ModuleRegistry` with `bindingProviders`,
  `callerResolvers`, and `configParsers`), `@ttt/cli-kit` (`CliModule`, `CommandDef`), and the `EventBus`.
  `ModuleRegistry` holds the loaded modules; the daemon routes delivery and the closed-seat sweep through ordered
  `bindingProviders` (native harnesses priority 1, tmux priority 2). Static `configParsers` (`"tmux"`, `"harnesses"`)
  are registered before checking `tmuxEnabled()` so `DaemonConfig.load()` and `config show|validate` always validate
  every module section with strictly JSON-serializable output. `@ttt/daemon` never imports `@ttt/tmux` or
  `@ttt/harnesses`; `@ttt/tmux` and `@ttt/harnesses` never import the daemon, board or CLI.
- Events: the daemon bus emits 15 domain-pure `daemon.*` envelopes (no secrets, routes, or pane leaks) and fans them
  out to `subscribe` connections; the CLI bus emits 6 domain-pure `cli.*` events (`cli.chat.joined`, `cli.chat.titled`,
  `cli.teammate.renamed`, `cli.teammate.left`, `cli.session.renamed`, `cli.command.finished`) and is flushed before
  exit. Payloads stay JSON-serializable. Hooks that need a result or an `AbortSignal` are capabilities, not events.
- `@ttt/tmux` is optional. `tmux.enabled` is `true`, `false` or `"auto"`; `tmuxEnabled` resolves `"auto"` with
  `findBinary("tmux", PATH)`, no subprocess. A disabled module is never added and `ttt tmux` runs
  `disabledTmuxCommand` (exit 2). The CLI decides with the caller's environment, the daemon with its own.
- Owners are cohesive classes; a package root composes them. Free functions stay only for stateless pure
  utilities with real external callers (`assertName`, `canonicalJson`, `isErrno`, `findBinary`, `boundedInt`,
  the `@ttt/engine` validators). No function forwards to a class method.
- Libraries: `zod` v4 validates every boundary (wire frames, retained results, config, layouts); `commander` builds
  every command tree; Drizzle typed query builders write all application SQL, with raw `sql` only for SQLite
  primitives (pragmas, blob slices, `coalesce` ordering); `fflate` writes and reads back legacy ZIP backups.
  Repeated domain values are closed `as const` vocabularies in `@ttt/core` (`RequestOp`, `QueryOp`, `ReceiptState`).
- `@ttt/engine` owns `src/schema.ts`, `src/database.ts` and the generated `migrations/`. `EngineStore(path)` is the
  path owner: `openWriter` initializes the schema and metadata in one immediate Drizzle transaction; `openReader`
  cannot create or initialize a store. Both validate the packaged SQL digest and refuse incompatible stores and
  return a `BoardDatabase`. Synchronous `write` callbacks return `{value, changed}` to update the newer-write counter
  atomically; `read` callbacks enforce `query_only`. Transaction handles must not escape callbacks. Released
  migrations never change; see [Adding a schema version](#adding-a-schema-version).
- `@ttt/board`: `Board` composes `mailbox` (`MailboxScheduler`) and `records` (`LayoutRepository`) over one
  `BoardDatabase`.
  - `mailbox/mailbox-scheduler.ts`: `MailboxScheduler` owns the transaction, store incarnation and config revision
    checks, idempotent replay and result retention (`operation_results`, body pins). Its dispatch is one switch over
    `RequestOp`, one `MailboxOperations` call per case. `query` supplies receipt-neutral pages; `lookup` observes
    retained results only; `bodyChunk` returns bounded immutable bytes; `settleExpired` changes at most 100
    overdue unread receipts.
  - `mailbox/mailbox-operations.ts`: `MailboxOperations`, one method per `RequestOp`; it never opens a transaction.
    `mailbox/request-parser.ts` (`RequestParser`) and `mailbox/result-codec.ts` (`ResultCodec`) are the closed
    request and result decoders.
  - `repositories/`: transaction-scoped `ThreadRepository`, `WaitRepository`, `NoticeRepository` (`notice-repository.ts`,
    read-only notices), `DeliveryRepository` (`delivery-repository.ts`, writer claim/recheck/finish/expire),
    `IdentityRepository`, `QueryRepository` (`query-repository.ts` over `query-codec.ts`, `mailbox-queries.ts`,
    `directory-queries.ts`), `WarningRepository` and `ViewBuilder`, plus database-scoped `LayoutRepository`
    (saved layouts and session records).
- Offline import (`@ttt/engine`): `LegacyImporter(boardsRoot)` scans without changing source files (`scan`, `plan`),
  validates historical facts and `import`s schema, rows, provenance ledger and metadata in one immediate
  transaction (`force: true` refuses a nonzero write counter). `EngineStore.inspect` is read-only and refuses
  sidecars. `cleanup` takes explicit consent and backup selection; `fflate` ZIPs are read back and verified before
  deletion (64 MiB source bytes, 8,192 entries, 1,024 UTF-8 bytes per name; engineering limits, not measured
  capacity). `DaemonConfig.copyLegacy` validates through the shared settings parser. Offline callers hold home
  ownership throughout.
- Store backup/restore (`@ttt/engine`): `EngineStore` owns the SQLite steps (`snapshot`, `settle`,
  `replaceIncarnation`). `StoreBackup` publishes `ttt.sqlite` then `manifest.json` (no replace) and
  `StoreBackup.verify` checks it; `restore` owns the `recovery/restore.json` phase record (`prepared`,
  `old-moved`, `installed`) and `resume` finishes an interrupted one. `ttt db` and `ttt migrate` are engine
  commands and hold daemon ownership for the whole operation. The worker barrier refuses intake while any
  restore record exists.
- Daemon lifecycle (`@ttt/daemon`): `HomeOwnership` retains the separate SQLite lifetime lock; `start.ts` performs
  client control/election; `guardian.ts` supervises candidate activation; `DaemonServer` (`serve.ts`) owns sockets,
  the optional WebSocket listener (`RemoteWsServer`) and one writer/two reader workers. `ControlProtocol` parses
  and encodes control and worker frames. Application SQL stays in `worker.ts`, which runs `Board`.
  The CLI's `daemon-entry.ts` builds the daemon's `ModuleRegistry`. The owner releases its lock only after
  worker exits, client closure, listener closure and owned socket cleanup. Only separate clients may probe
  `owner.db`; opening/closing it elsewhere in the owning process can release POSIX locks.
  `dispatch.ts` routes versioned calls to a fair single-writer queue and two reader lanes. It accounts
  partial, queued and executing input before admission and reserves output before posting work. Ordinary
  frames are at most 8 MiB; streams use at most 64 KiB raw chunks with ordered offset/digest validation.
  Each socket has 8 MiB application output plus one 64 KiB control slot. Global output stays within
  64 MiB, including 8 MiB reserved control headroom. Disconnect does not cancel an admitted mutation.
- Remote transport: `remote` config enables a WebSocket listener with a required Bearer token and optional
  native TLS. `@ttt/daemon-client` picks Unix or WebSocket from `TTT_REMOTE_URL`/`TTT_REMOTE_TOKEN`.
- `@ttt/daemon-client` correlates fresh call IDs, bounds pending calls and validates complete responses before
  success. `recovery.ts` owns canonical immutable request envelopes, private directories, exclusive hard-link
  publication and repeated durability checks before dispatch. `invoke.ts` reconciles exact results and bulk
  successors, writes complete output, then removes matching child envelopes before their root. `output.ts`
  awaits bounded writes and keeps output errors sticky.
  Local `recover list`/`show` bypass ordinary context and never autostart; retry requires saved input and
  may start the owner. List output is bounded to 1 MiB and 1,000 records with lexical continuation.
  Status/stop bypass config parsing; start/restart load runtime config solely in the daemon candidate
  (`DaemonConfig.load`), keeping one in-memory snapshot until restart. Restart validates the file before
  stopping the current daemon and uses that exact validated snapshot for the replacement.
- `config show` / `config validate` use the daemon-owned config path without leaving a daemon running when
  stopped (`show` reports `source: "active"` from a running daemon or `source: "disk"` when stopped; `validate`
  checks the disk file without applying it). Runtime config uses `config.jsonc` before `config.json`, rejects
  a malformed selected file, and ignores old settings files. Ordinary CLI commands never read or hash the
  runtime config file; they read only caller environment (`callerEnv`) and fetch runtime settings and the
  daemon-issued `configRevision`/`instanceId` snapshot from the daemon control socket (`op: "config"` / `status`),
  binding every follow-up API/records call to that snapshot (refusing if the owner changes mid-invocation).
  `DaemonConfig.load` enforces the 64 KiB `CONTROL_LIMIT` wire frame bound at preflight, and
  `ControlProtocol.parseControlResponse` validates the nested config snapshot strictly. Changed revisions
  after restart still fence incompatible pending requests while exact retained replay stays intact.
- The `Tmux` adapter in `@ttt/tmux` never reads settings or the board. It takes `TmuxOptions` and an injectable
  command runner — the only injection point. Every failure surfaces as a typed `TmuxError` over the closed
  `TmuxFailure` vocabulary (`no_server`, `no_session`, `no_target`, `pane_dead`, `bad_option`,
  `no_client`, `timeout`, `unknown`); options are written with explicit targets, never `-g`. It owns
  the `@ttt_*` option names (`UserOption` in `options.ts`); nothing else spells them.
- Application `process.env` reads live in `packages/daemon/src/config/env.ts` (`callerEnv`: `TTT_HOME`, `TMUX_PANE`,
  `PATH`, chat IDs, `TTT_REMOTE_URL`, `TTT_REMOTE_TOKEN`). Daemon config loading and codecs live in
  `packages/daemon/src/config/{env,daemon-config,config-codec}.ts`.
  Application code receives typed options; tests and verification may set isolated child environments.
- `TttApp` (`packages/cli/src/main.ts`) is the composition root: it builds one `commander` program, mounts the
  mail commands and each module's `CommandDef` subtree, and runs it. `cli-context.ts` holds `CliContext`
  (`bus`, `registry`, `client`, `settings`) with no concrete `Tmux` or harness imports; `request-builder.ts` and
  `message-formatter.ts` hold request assembly and output formatting.
- `@ttt/harnesses`: organized into `packages/harnesses/src/{claude,codex,opencode,antigravity}/` (each owning its
  wake, route discovery, title, `onJoined` cleanup, hook handler, and setup editor), composed by `HarnessRegistry`
  (`registry.ts`), `presets.ts`, `setup.ts`, and `hook.ts` (`ttt hook`).
- `packages/tmux/src/commands/tmux-context.ts` builds the `ttt tmux` verb context from the shared
  `CommandContext`: records client, pane registration, no sender identity. `--session NAME` after the verb
  selects the session, else `pickSession`; running outside tmux is fine. `TmuxCliSubscribers`
  (`packages/tmux/src/subscribers/cli-subscribers.ts`) reads its own `$TMUX_PANE` and handles pane stamps/labels
  (labeling solely on `cli.chat.titled`).
- `packages/cli/src/commands/session.ts` (`ttt session`) manages pure board sessions only (`create`, `rename`,
  `list`); tmux session creation and binding live in `ttt tmux create-session` and `ttt tmux restore`.
  `ttt session rename` emits `cli.session.renamed` so `@ttt/tmux` renames its bound tmux session when enabled.
- Session records and layouts live in the application store. `packages/core/src/sessions/session-record.ts` and
  `packages/tmux/src/layout.ts` parse, validate and serialize their JSONC text; runtime never reads old files.
- Layouts: `packages/tmux/src/layout.ts` holds the schema and parser; `ttt tmux layout import|export` does the
  file transfer. Every error names file and path. `LayoutPane.agent` is a string (an agent's name, checked with `assertName`) or `true`
  (shorthand for an agent named like the window); one name seated twice is `seats agent "X" twice`;
  `title` is a helper-pane title, refused on an agent pane.
  `packages/tmux/src/commands/build.ts` builds a layout into a session: panes in file order, each extra pane
  split from the pane created last so `pane_index` follows the file (the saved `layout` string binds
  cells by index); the `agent` panes are stamped — a window whose panes mark none has no agent;
  `title` stamps `@ttt_title`; `setup.ts` validates each pane's `harness` against the declared
  harnesses before building (exit 2 naming the pane); the shorthand `{ "name": "X" }` parses as one
  shell agent pane.
  `save.ts` captures (`savePane` emits `@ttt_title` as `title`; without `@ttt_command` the launch line comes from the process tree via `ps -e`, saver subtree excluded, `source: "tree"`), `restore.ts` restores, `layout.ts` lists, imports and exports.
  `createSession` in `commands/setup.ts` is the shared flow; the placeholder window
  `ttt-setup` exists only until the layout's windows are up. Layout parsing is covered by
  `packages/cli/tests/layout.test.ts`.
- One operation lives in one file. `commands/send.ts` holds `send` (one target, several, or `--all`) and the shared
  `deliver` flow; `commands/thread.ts` holds the `ttt thread` verbs (new, reply, send, add, view, name/close/reopen);
  `commands/inbox.ts` holds the read side and its formatters; `commands/cancel.ts` owns the sender's retract flow.
- Short IDs (schema 10): `threads.ref` (`T<YYYYMMDD>-<N>`) and `messages.thread_seq`; `ThreadRepository.storedId`
  resolves a typed short ID to the stored `ttt-...` one, and `ViewBuilder.message` adds `ref`, `threadRef`,
  `threadName`.

## Toolchain

CI selects Node and pnpm versions; local development uses Corepack/pnpm. Source is strict,
erasable ESM TypeScript; relative imports use `.ts` specifiers and run directly under Node's type
stripping. No enums, namespaces, or parameter properties.

```sh
pnpm install
pnpm run typecheck   # tsc over all packages
pnpm run lint        # eslint (stylistic + typescript-eslint strict, copied from the harness workspace)
pnpm run check:code  # test share <= 20% and zero-threshold duplicate detection
pnpm run test        # vitest run (packages/*/tests/*.test.{ts,mjs})
pnpm run build       # CLI bin, daemon worker and subpath exports
pnpm run check       # all of the above, in order
pnpm ttt --help      # run the CLI from source
```

## Dev loop

Scratch files, audit logs, downloads, and disposable checkouts belong in the ignored root `tmp/` directory.
Record user-facing changes in root `CHANGELOG.md`. IDs such as `DEC-146` in code and tests are defined in
[GLOSSARY.md](GLOSSARY.md); add the entry before citing a new ID.
Three Compose services, one `Dockerfile` (Node base image digest-pinned, tmux archives SHA-256 checked):

| Service | Where | Does |
| --- | --- | --- |
| `test` | CI and local | builds the package and runs the test suite against one tmux build (`TMUX_VERSION`: `3.2` supported minimum, `3.4` default, `3.8` current). CI runs all three. No host mounts, no keys. |
| `verify` | local only | packs the CLI, installs it beside the latest Claude Code, Codex, OpenCode and Antigravity CLIs and drives each real TUI in tmux (`docker/scripts/`). Needs model access (below). |
| `dev` | local only | the `test` image with the checkout bind-mounted at `/workspace`; run any check through `exec` without rebuilding. |

```sh
TMUX_VERSION=3.2 docker compose run --build --rm test
docker compose run --build --rm verify
docker compose up -d dev && docker compose exec dev pnpm install
docker compose exec dev pnpm exec vitest run packages/cli/tests/recovery.test.ts
docker compose down
```

`verify` model access, never committed. Each harness takes one route, the first that applies:

1. Sign-in (OAuth) file: copy it into the ignored `docker/secrets/` and attach it as a Compose secret (below).
2. Native key in `docker/secrets/lab.env` (copy `docker/lab.env.example`).
3. The optional OpenAI/Anthropic-compatible proxy (`TTT_LAB_PROXY_URL`, `TTT_LAB_PROXY_KEY`); not Antigravity.

| Harness | Sign-in file (host source) | Native key |
| --- | --- | --- |
| Claude Code | `claude-credentials.json` (`~/.claude/.credentials.json`) | `ANTHROPIC_API_KEY` |
| Codex | `codex-auth.json` (`~/.codex/auth.json`) | `OPENAI_API_KEY` |
| OpenCode | `opencode-auth.json` (`~/.local/share/opencode/auth.json`) | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY` |
| Antigravity | `antigravity-oauth-token` (Linux keyring: `secret-tool lookup service gemini username antigravity`) | `GEMINI_API_KEY` |

The lab starts each TUI without the credentials of the other routes, so a native key never reaches the proxy and a
selected credential that fails is reported as a failure, never replaced. A harness with no route fails; pick fewer
with `TTT_LAB_HARNESSES` via `docker compose run --rm -e TTT_LAB_HARNESSES="opencode opencode-standalone" verify`;
it takes any of `claude`, `codex`, `opencode`, `opencode-standalone` and `antigravity` (default: all).
OpenCode runs every case twice: `opencode` uses the default background service (the shared-service
path real users have, with its `service.json` registration), `opencode-standalone` runs `--standalone` (private
server in the TUI, no registration). Sign-in files reach `verify` only, through an untracked `compose.override.yaml` (Compose
loads it automatically), and are copied into the container's in-memory home, so token refreshes never touch the
host copy. `dev` masks `docker/secrets/`, keys included. The same file holds `extra_hosts` for a proxy host your DNS does not resolve:

```yaml
services:
  verify:
    secrets: [antigravity-oauth-token]
secrets:
  antigravity-oauth-token: { file: ./docker/secrets/antigravity-oauth-token }
```

`verify` prints live progress, versions, each harness's route, then one `PASS`, `FAIL step` or `n/a` line per case.
Only those lines reach stdout and the `lab-out` volume, built from lab-owned names and redacted. Raw command
logs, screens and model answers can hold a refreshed token, so they stay in the container's memory and are gone at
exit; to read them, run the lab inside `docker compose run --rm --entrypoint bash verify`. Rebuild `dev` only after a `Dockerfile` change.

`check:code` runs `check:code:density` (`agent-loader codebase-audit report`), which reports the test share per
package group where `agent-loader` is installed and never fails the check (DEC-127). Test code across
`packages/*` stays at or below 20% of package code.
Migration SQL is not counted, so the host and the verify image report the same number;
then jscpd with the copied harness configuration. Keep tests few and scenario-based: one test per behavior a
user or package depends on, with real files, SQLite, daemons and private tmux servers at those boundaries.

`pnpm run check:load` runs the ACC-35 storage workload (`packages/cli/tests/load.test.ts`, via `vitest.load.config.ts`):
0/10,000/100,000 messages, 2,000/20,000 unread backlog, twelve writers, one held reader. It needs a few minutes, so
`pnpm run check` excludes it. It writes sizes, query plans and
latencies to `tmp/storage-load-*/result.json`; it asserts plans, WAL reuse, bounds and preserved history,
never latency beyond the five-second response budget. The file still counts toward the test share.

The root package `bin` points at `packages/cli/src/ttt.ts`, so `pnpm add -g .` at the root puts a `ttt` on your PATH
that runs the current source. Edit, save, run: no build. `publishConfig.bin` swaps to `dist/ttt.mjs` for
`pnpm pack` and publishing.

`pnpm build` uses tsdown (root `tsdown.config.ts`) for the single public CLI, the internal store
module and the daemon worker (`dist/daemon-worker.mjs`, a separate build beside `dist/ttt.mjs`). Store
and worker code bundle Drizzle. Generated Board SQL/snapshot assets ship under the package's
`migrations/` directory and resolve relative to the module, not the caller's working directory.

## How a normal send flows

1. `commands/send.ts` resolves target names through the daemon directory: durable teammates first,
   then (only for a verified tmux caller) an exact seat carried as a registration claim.
2. The request carries a verified `RegistrationClaimV1`; the daemon resolves or creates the durable
   session, teammate and immutable binding in the same writer transaction as the message and receipts.
   A rejected request leaves no identity, message or result. Retrying the same request ID returns the
   committed result instead of sending again.
3. The daemon scheduler owns notifications: it batches normal mail and pastes one summary line into the
   recipient's exact seat, or skips paste when a wait holds the mailbox. `--urgent` bypasses the quiet
   gate. `ttt tmux quiet` marks `@ttt_gui` on the active pane so notifications are suppressed there (`--off` clears it).
4. After a committed claim the CLI adopts the resolved identity, stamps `@ttt_agent` on its pane, then
   mirrors unread counts into `@ttt_unread` badges for every non-read-only command.
5. A chat ID from `settings.chats` decides first: a bound chat is its teammate, with no tmux call; an
   unbound chat exits 2 naming `ttt join`. The pane is never used for a chat. `ttt join` writes the
   binding in one non-retained writer operation and never touches the pane binding.
6. Only a caller with no chat ID uses the registered pane, verified through `Identity.evidence` (server
   generation, session object, pane membership) before any request. With neither, exit 2. `ttt hook`
   resolves the same way, reads the `notices` query and prints names, counts and IDs only; an unbound chat
   gets nothing.

## Blocking reads (`--wait`)

`read --wait` and `send/reply --wait` create a durable wait row in the daemon. The CLI opens
the wait (or claims the one a send opened), polls a linked read against the frozen deadline, and finishes
it with `wait-finish` on timeout; a `WAIT_CLOSED` answer is terminal. Idle waits ramp 120/180/240/300 s
and exit after `wait.maxIdle` empties. The daemon refuses a mutual wait. A waiting recipient is not
pasted; the wait returns the mail itself. No receipt changes on timeout.

## Tests

Vitest scenario tests, with test code at most 20% of each package group's code (`pnpm run check:code:density`).
Tests are minimal: e2e, real validation (packed install, upgrade, container, daemon recovery, private tmux server) and
workflow scenarios; no unit test that a scenario already proves.
Test panes run no shell: they start `dd of=/dev/null status=none`, which takes pasted notices and typed text and
runs nothing. A pane that must run a command gets it as its start command. Both vitest configs also set
`HISTFILE=/dev/null HISTSIZE=0` as a second layer, and `TMPDIR`, `TMUX_TMPDIR` and `GIT_CEILING_DIRECTORIES` to
`tmp/`: scratch homes, daemon sockets and private tmux sockets stay in the ignored repository
folder, never `/tmp`, and scratch folders never see this checkout as their git root. The longest test socket path
(a fake Codex control socket under a scratch home) is 104 bytes on the host checkout and 90 in the container,
below the 108-byte Unix limit; a deeper checkout path would need a shorter `TMPDIR`.
Tests that need tmux start a private server socket: `packages/tmux/tests/tmux.test.ts` (the package
adapter) and `packages/cli/tests/e2e.test.ts` (the real CLI from source with the environment tmux gives
a process inside a pane (`TMUX`, `TMUX_PANE`, plus a temp `TTT_HOME`; vitest sets `TTT_TEST_QUIET_MS=1000` for a 1 s quiet window), asserting
on `capture-pane` output and the SQLite store). Neither touches your own tmux session. The CLI e2e declares
a `shell` harness in its settings file (`bin sh`, a prompt regex), so its opens never depend on the
machine's `harnesses` section, and covers the seat model end to end (a second pane becomes WINDOW-N;
a window with no registered agent is an unknown target; mail queued before registration arrives once).

## Adding a setting

1. Add the field to `RuntimeSettings` (or `CallerEnv`) in `packages/core/src/types.ts` and its default in
   `packages/daemon/src/settings.ts`.
2. Add its key to the matching `SECTION_KEYS` list in `settings.ts` and validate it there (a `zod` schema for a
   new section).
3. Add it to `config.schema.json` with the same bounds and default.
4. Modules read it from `CommandContext.settings` or `DaemonSubscriberContext.settings`.
5. Document it in the README table. Cover it in the command scenario that reads it, not a unit test.

## Adding a command

1. Mail commands: write a `commander` builder in `packages/cli/src/commands/` that takes `CliScopes`, and mount
   it in `TttApp`. Module commands: export a `CommandDef` (`build(scope)` returns a `Command`) from the owning
   package and list it in that module's `commands`.
2. Add a line to `COMMAND_USAGE` (or the module's usage text).
3. Declare options with `cliCommand` and `commander`; read a `-- body` through `commandBody`, and message
   options through `withMessageOptions`. Unknown options exit 2.
4. Cover it in a workflow scenario in `packages/cli/tests/e2e.test.ts` or `commands.test.ts`. Add no unit test a scenario already proves.

## Adding a tmux verb

1. Write `packages/tmux/src/commands/<verb>.ts` with a function taking `TmuxVerbContext` and typed options.
2. Declare it with `verb(...)` and its options in `buildTmuxCommand` (`commands/index.ts`) and add it to
   `TMUX_USAGE`.
3. Cover it in `packages/tmux/tests/tmux.test.ts` or the CLI e2e. Verbs starting with `_` are
   internal hook entries and stay out of the usage list.

## Adding a schema version

1. Edit `packages/engine/src/schema.ts` and generate one new dated migration folder in
   `packages/engine/migrations/` with `drizzle-kit generate --dialect sqlite --schema ./src/schema.ts --out ./migrations --name NAME`
   (run from `packages/engine`, in the verification container). Never edit a released migration. The
   `db:generate` script wipes the folder and rebuilds `initial`; do not use it for an upgrade.
2. In `packages/engine/src/database.ts`, bump `SCHEMA_VERSION` and `READER_VERSION` (now 10), set
   `SCHEMA_DIGEST` to the new migration's SHA-256 and keep the older digest in `MIGRATION_DIGESTS`. The
   store refuses to start when the packaged digests differ.
3. The daemon applies the missing migrations to an older store on start, in one immediate transaction.
   Readers stay strict: a store newer than the code is a hard error (`STORE_NEWER`). No fallbacks.
4. Cover the upgrade in a scenario: open a store at the previous version, start the daemon, check the data
   and the new version. Old JSON `boards/` trees are `ttt migrate` input, not a schema step.

## tmux verb files

- `packages/cli/src/context.ts` builds the `Context`; the tmux caller comes from the module's `callerResolver`. An unstamped caller's default name is the
  window name when no live agent in the session has it, else `WINDOW-N` (`defaultName`; naming
  only, no routing meaning). A committed claim stamps the pane (`adoptClaims`); `Context.claimed`
  says this run registered it. `whoami` and `read --count` call `ensureRegistered` (`commands/messages.ts`),
  which binds an unbound pane through the `register` operation (no message, cancel or receipt row;
  never retained, so repeating it is a no-op). `requireAgent`/`agentIn` resolve a name to
  `Agent = { window, seat }` through `resolveAgent`: the pane stamped NAME in the session, nothing
  else; a window name is never an agent.
- `packages/tmux/src/commands/target.ts` holds the shared pane truth: `requireSession`, `resolveAgentTarget`
  (NAME -> the pane stamped NAME, else `unknown target`), `resolvePaneTarget` (`parsePaneAddress`:
  NAME -> agent, WINDOW.N -> `pane_index`, %id; `agent` is the stamp there if any), and `requireTypable` (the two refusals: dead pane,
  `synchronize-panes` on).
- `lifecycle.ts` is create/close/rename/respawn; `typing.ts` is type/press; `screen.ts`
  is wait. `setup.ts` holds `createSession`, the session-creation flow behind `restore`. Pastes go through
  `Input.sendText` (`@ttt/tmux`), which waits for 2 s of screen quiet first
  (`Screen.waitForQuiet`, hashes only, 15 s cap, urgent skips it) so a notification never
  clears a line a human is typing in.
- `normalize-window.ts` (the hook verb) pins the profile on a new window and, when tmux named the
  window itself, renames it `W-N` — `FURNITURE_STEM` in `names.ts` and `isScratchName`, the one
  shape `send --all` skips. Lowest free N against live
  windows and live stamps. It never stamps.
- `packages/harnesses/src/presets.ts` owns the harness settings: `HarnessSettings` (`declared`,
  `defaultName`, `source`), `ResolvedHarness` (`name`, `bin`, `ready`, `limited?`, `note?`), `shippedHarnesses`
  (no `harnesses` section: every preset allowed, no default), and `parseHarnesses` (only declared
  names allowed; `bin`/`ready` required without a preset; exactly one `default: true`; overriding
  `ready` drops the preset's note; `limited` is a placeholder — parsed and carried, matched nowhere
  yet, until each harness's out-of-tokens screen line is captured from a real limited pane). `packages/daemon/src/settings.ts` parses the section into `Settings.harnesses` and
  carries `Settings.path` (the caller's `PATH`) so `doctor` can find binaries.
- `lifecycle.ts` resolves what a pane runs: `withBareValues` (a lone `--harness` or `--pane` is a
  flag, not a value), `resolveProgram`/`pickHarness` (default or declared harness, the exact refusal
  lines), `pickWindow`/`takenNames` (a new name avoids live windows and live stamps), and
  `awaitReady` (harness regex or `--ready`, visible screen only). `create --pane` seats
  an agent (`@ttt_agent=NAME` on its own pane), regardless of whether it runs a shell,
  harness, or custom command. `create --window` stamps an agent named like the window; existing windows
  are refused without restarting. Harnesses additionally stamp `@ttt_harness` and commands
  stamp `@ttt_command`. Shells reject readiness flags.
- `names.ts` owns window names: `MAX_WINDOW_NAME` (12, fits the bar), `checkWindowName` (charset
  plus the length error), `generateWindowName` (`<STEM>-N` from the resolved harness or `SHELL` for create, `W` for the normalization hook,
  lowest N free of live windows and live stamps), and `generateSeatName` (`WINDOW-N` counting from 2 when
  the window name is taken).
- `doctor`'s window findings (`windowFindings(window, historyLimit, live)`) report twin stamps (`warn window X: panes %a and %b are both stamped @ttt_agent=Y; the first wins`),
  dead panes (the fix names the seated agent, `ttt tmux respawn REVIEWER-2`),
  and thin history. `harnessFindings` lists the section and finds each `bin` on `Settings.path`
  (`findBinary`: absolute as is, else first PATH hit), warning when it is missing. It also reports
  skill installs, read-only (`@ttt/core` `skill-status.ts` walks `~/.agents/skills`,
  `~/.claude/skills`, `~/.codex/skills`, `~/.config/opencode/skills`, `~/.cursor/skills`,
  `~/.gemini/skills`, `~/.copilot/skills`): ok when a copy or symlink matches the binary version,
  warn on stale versions (fix: `npx skills update ttt` for copies, update the checkout for
  symlinks), broken links, and no install at all. ttt never installs skills, never prompts, and
  never writes to agent directories; the tarball ships `skills/ttt/` (`SKILL.md` plus `references/`; `files` + `prepack`),
  and that is the whole story.

## Structure

- `packages/board/src/mailbox/` holds the scheduler, the per-op operations and the two codecs;
  `packages/board/src/repositories/` holds one class per store area. `packages/engine/src/schema.ts` and
  `database.ts` own the generated store.
- `packages/tmux/src/` is one class per file composed by the `Tmux` root; `inventory.ts` also owns the tree
  parsers.
- `packages/cli/src/commands/inbox.ts` keeps the read side and its formatters together. The formatters have
  one caller; moving them out would shred the flow.
- Shared helpers live with their owner: `winnersByName` beside `compareWindowIds` in `@ttt/tmux`,
  `isErrno` and `canonicalJson` in `@ttt/core`, `messageTags` local to the inbox formatters.
- Test tmp roots stay per-package. Sharing fixtures across packages would couple owners for a few lines.

## Release

Releases are owner-gated in two steps: publishing a GitHub Release (tag `vX.Y.Z`, matching
the root `package.json` version) runs `.github/workflows/release.yml`, which verifies the tag version and the
tag's exact checkout SHA, runs the full containerized tmux verification matrix, then *stages* the
package on npm via OIDC trusted publishing. A maintainer then approves it
(`pnpm stage approve <id>` with 2FA, or the Approve button on npmjs.com) and only then does the version
go live. Merging to `main` never publishes; neither does a bare tag push without a release. Prereleases
are skipped by the workflow and never reach npm. The trusted publisher entry is stage-only on purpose:
CI can stage, only humans can ship. First-ever publish is manual
(the package must exist before a trusted publisher can be attached):
`pnpm publish --access public` from a clean checkout, then attach the trusted
publisher (repo `tasarren/ttt`, workflow `release.yml`, no environment) on the package page. Never
publish from a dev machine after that.

The root `package.json` is the published `@tasarren/ttt`; `packages/*` are private workspace packages
bundled into it. `@ttt/tmux` is not published separately.

The root `package.json` version is the source. `packages/cli/src/version.ts` imports it (tsdown inlines
it into the bundle). Bump every package with one command, then edit the `version:` line in
`skills/ttt/SKILL.md` by hand; `ttt tmux doctor` reports a skill version that differs from the binary:

```sh
pnpm -r --include-workspace-root exec pnpm version X.Y.Z --no-git-tag-version
```

```sh
pnpm run check
# bump the version, merge via PR, then press Publish on a GitHub Release
# (or: gh release create vX.Y.Z --generate-notes)
```

Local tarball check (no registry involved):

```sh
pnpm pack --dry-run             # asserts dist/ttt.mjs + README + LICENSE land in the tarball
pnpm pack                       # tasarren-ttt-<version>.tgz with bin -> dist/ttt.mjs
pnpm add -g ./tasarren-ttt-*.tgz  # install the tarball anywhere
```

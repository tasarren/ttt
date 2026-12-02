# Developing ttt

## Layout

```
packages/
  tmux/        @ttt/tmux        the tmux adapter, one class per file: runner, context (identity),
                                inventory, sessions, windows, panes, input, screen, options, hooks,
                                profile, setup, composed by the `Tmux` root
  board/       @ttt/board       SQLite schema, durable operations and saved records; no tmux imports
  migrations/  @ttt/migrations  offline JSON import, backup/restore and legacy source scanning
  cli/         @tasarren/ttt    the `ttt` bin: settings, argument parsing, commands, daemon and client
```

Ownership rules:

- `@ttt/board` never imports tmux. It owns the SQLite schema, initialization and atomic mailbox/replay
  operations. Delivery scheduling belongs to the daemon, which calls tmux through `@ttt/tmux`.
- Badges live in the CLI (`packages/cli/src/badges.ts`), the only place holding both mailbox counts and
  tmux; the counts come from the daemon's receipt-neutral directory query.
- `@ttt/migrations` owns offline JSON import, backup/restore and the untouched legacy source scan.
- Foundation store: `@ttt/board` owns `src/schema.ts`, `src/database.ts` and generated `migrations/`.
  `openWriter` initializes the eighteen-table schema and metadata in one immediate Drizzle transaction; `openReader` cannot create or initialize a store. Callers hold home ownership.
  Both validate the packaged SQL digest and refuse incompatible stores. Synchronous `write` callbacks return
  `{value, changed}` to update the newer-write counter atomically; `read` callbacks enforce `query_only`.
  Transaction handles must not escape callbacks. Released migrations never change; see
  [Adding a schema version](#adding-a-schema-version).
  `MailboxOperations` holds that database and a validated config revision. Its `execute` validates immutable
  requests, commits mailbox effects with exact retained results, and replays without fresh effects. `query`
  supplies receipt-neutral peek/inbox/status/thread pages. `lookup` observes retained results only;
  `bodyChunk` returns bounded immutable bytes for oversized history. `settleExpired` separately changes at most
  100 overdue unread receipts. Request/result declarations and decoders live in `src/operations/`.
- `@ttt/migrations` exports `importBoards({boardsRoot, databasePath, now})` for offline library callers
  holding home ownership. It scans without changing source files, validates historical facts, maps distinct
  capitalized/suffixed names and reports missing receipts. Board's `createImportedStore` creates generated
  schema, imported rows, provenance ledger and initial metadata in one immediate transaction. Existing
  destinations and sidecars refuse for fresh creation. The import starts with a new incarnation and zero newer writes.
  A post-commit close failure reports `ImportStoreError.committed = true` and retains the database.
  With `force: true`, Board's `rebuildImportedStore` validates the existing schema, integrity and import
  ledger, refuses a nonzero transactional write counter, and rebuilds the same database in one immediate
  transaction. Recognized interrupted stores recover through SQLite, not staged database replacement.
  `inspectStore` supplies read-only inspection; it refuses sidecars rather than pretending an immutable
  main-file read includes WAL contents. Offline callers hold home ownership throughout these operations.
  CLI-owned `copyLegacySettings` validates supported values through the shared settings parser and publishes
  absent config without replacement. Migration's `legacy/cleanup.ts` separately accepts explicit cleanup
  consent and backup selection. Requested ZIPs are readback-verified before deletion. ZIP32 support is
  limited to 64 MiB source bytes, 8,192 entries and 1,024 UTF-8 bytes per entry name; these are engineering
  limits, not measured capacity. Cleanup without backup does not inherit archive size limits.
  CLI `commands/migrate.ts` wires these into `ttt migrate`. Board never imports migrations.
- Store backup/restore (TASK-28): Board's `snapshotStore`, `settleStore` and `replaceIncarnation` own the
  SQLite steps. Migrations' `backup.ts` publishes `ttt.sqlite` then `manifest.json` (no replace) and
  `verifyBackup` checks it; `restore.ts` owns the `recovery/restore.json` phase record
  (`prepared`, `old-moved`, `installed`) and `resumeRestore`, which rolls back or completes from the
  installed incarnation. CLI `commands/db.ts` holds `daemon/ownership.ts` for the whole operation. The
  worker barrier refuses intake while any restore record exists.
- Daemon lifecycle lives in CLI `daemon/`: `ownership.ts` retains the separate SQLite lifetime lock;
  `start.ts` performs client control/election; `guardian.ts` supervises candidate activation; `serve.ts`
  owns sockets and one writer/two reader workers. Application SQL stays in `worker.ts`. Control protocol
  compatibility is independent of application schema readability. The owner releases its lock only after
  worker exits, client closure, listener closure and owned socket cleanup. Only separate clients may probe
  `owner.db`; opening/closing it elsewhere in the owning process can release POSIX locks.
  `dispatch.ts` routes versioned calls to a fair single-writer queue and two reader lanes. It accounts
  partial, queued and executing input before admission and reserves output before posting work. Ordinary
  frames are at most 8 MiB; streams use at most 64 KiB raw chunks with ordered offset/digest validation.
  Each socket has 8 MiB application output plus one 64 KiB control slot. Global output stays within
  64 MiB, including 8 MiB reserved control headroom. Disconnect does not cancel an admitted mutation.
  `client/connection.ts` correlates fresh call IDs, bounds pending calls and validates complete responses
  before success. `client/recovery.ts` owns canonical immutable request envelopes, private directories,
  exclusive hard-link publication and repeated durability checks before dispatch. `client/invoke.ts`
  reconciles exact results and bulk successors, writes complete output, then removes matching child
  envelopes before their root. `client/output.ts` awaits bounded writes and keeps output errors sticky.
  Local `recover list`/`show` bypass ordinary context and never autostart; retry requires saved input and
  may start the owner. List output is bounded to 1 MiB and 1,000 records with lexical continuation.
  These paths do not switch ordinary JSON commands. Status/stop bypass config
  parsing; start/restart load runtime config solely in the daemon candidate (`loadDaemonConfig`), keeping one
  in-memory snapshot until restart. Restart validates the file before stopping the current daemon and uses
  that exact validated snapshot for the replacement.
- `config show` / `config validate` use the daemon-owned config path without leaving a daemon running when
  stopped (`show` reports `source: "active"` from a running daemon or `source: "disk"` when stopped; `validate`
  checks the disk file without applying it). Runtime config uses `config.jsonc` before `config.json`, rejects
  a malformed selected file, and ignores old settings files. Ordinary CLI commands never read or hash the
  runtime config file; they read only caller environment (`callerEnv`) and fetch runtime settings and the
  daemon-issued `configRevision`/`instanceId` snapshot from the daemon control socket (`op: "config"` / `status`),
  binding every follow-up API/records call to that snapshot (refusing if the owner changes mid-invocation).
  `loadDaemonConfig` enforces the 64 KiB `CONTROL_LIMIT` wire frame bound at preflight, and `parseControlResponse`
  validates the nested config snapshot strictly. Changed revisions
  after restart still fence incompatible pending requests while exact retained replay stays intact.
- `@ttt/tmux` never reads settings or the board. It takes `TmuxOptions` and an injectable command
  runner — the only injection point. Every failure surfaces as a typed `TmuxError` over the closed
  `TmuxFailure` vocabulary (`no_server`, `no_session`, `no_target`, `pane_dead`, `bad_option`,
  `no_client`, `timeout`, `unknown`); options are written with explicit targets, never `-g`. It owns
  the `@ttt_*` option names (`UserOption` in `options.ts`); nothing else spells them.
- Application `process.env` reads live in `packages/cli/src/settings.ts` (`TTT_HOME`, `TMUX_PANE`).
  Application code receives typed options; tests and verification may set isolated child environments.
- `packages/cli/src/context.ts` is the composition root: it resolves settings, resolves the caller
  (joined chat, else registered tmux pane), and opens one daemon connection and recovery store per invocation. Commands are
  `(argv, ctx) => Promise<void>` and are dispatched from a single map in `main.ts`.
- `packages/cli/src/tmux-context.ts` is the second composition root, for `ttt tmux` verbs:
  no store, no sender identity. `--session NAME` after the verb selects the session, else `pickSession` (`session-name.ts`); running outside tmux is fine.
- `packages/cli/src/commands/session.ts` (`ttt session`, dispatched from `ttt.ts`) needs no caller identity. Board ops
  `session-create` (binds a tmux session from a pane claim) and `session-rename` are never retained; tmux runs first on
  create (`createSession` in `tmux/setup.ts`), last on rename.
- Session records and layouts live in the application store. `packages/cli/src/session-record.ts` and
  `layout.ts` parse, validate and serialize their JSONC text; runtime never reads old files.
- Layouts: `packages/cli/src/layout.ts` holds the schema and parser; `ttt tmux layout import|export` does the
  file transfer. Every error names file and path. `LayoutPane.agent` is a string (an agent's name, checked with `assertName`) or `true`
  (shorthand for an agent named like the window); one name seated twice is `seats agent "X" twice`;
  `title` is a helper-pane title, refused on an agent pane.
  `commands/tmux/build.ts` builds a layout into a session: panes in file order, each extra pane
  split from the pane created last so `pane_index` follows the file (the saved `layout` string binds
  cells by index); the `agent` panes are stamped — a window whose panes mark none has no agent;
  `title` stamps `@ttt_title`; `setup.ts` validates each pane's `harness` against the declared
  harnesses before building (exit 2 naming the pane); the shorthand `{ "name": "X" }` parses as one
  shell agent pane.
  `save.ts` captures (`savePane` emits `@ttt_title` as `title`; without `@ttt_command` the launch line comes from the process tree via `ps -e`, saver subtree excluded, `source: "tree"`), `restore.ts` restores, `layout.ts` lists, imports and exports.
  `createSession` in `commands/tmux/setup.ts` is the shared flow; the placeholder window
  `ttt-setup` exists only until the layout's windows are up. Layout parsing is covered by
  `packages/cli/tests/layout.test.ts`.
- One operation lives in one file. `commands/send.ts` holds `send` (one target, several, or `--all`) and `reply` because they
  share the same `deliver` flow; `commands/inbox.ts` holds the read side and its formatters;
  `commands/cancel.ts` owns the sender's retract flow over `board.cancel` and `board.messagesByReplaceKey`.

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
pnpm run build       # tmux library and CLI
pnpm run check       # all of the above, in order
pnpm ttt --help      # run the CLI from source
```

## Dev loop

Reusable maintenance and verification scripts live in `.orchestrator/scripts/`; they run in CI and the container but eslint ignores all of `.orchestrator/`. Scratch files,
audit logs, downloads, and disposable checkouts belong in the ignored `.orchestrator/tmp/` directory.
Release roadmaps live in `.orchestrator/plans/`. Record user-facing changes in root `CHANGELOG.md`.
CI uses the same multi-stage Docker verification as local release checks: Node `26.12.1`, pnpm
`12.15.0`, and a tmux matrix covering `3.2` (supported minimum), `3.4` (Ubuntu runner baseline),
and `3.8` (current upstream release). Each version runs the full workspace check.

```sh
sh .orchestrator/scripts/verify-container.sh       # entire CI matrix, Docker only required
sh .orchestrator/scripts/verify-container.sh 3.4   # reproduce one matrix job
TMUX_VERSION=3.4 docker compose build verify       # build without running checks
TMUX_VERSION=3.4 docker compose run --build --rm verify # build + check one version
```

`Dockerfile` has `base`, `tmux-build`, `dependencies`, and `verify` stages. Tmux release archives
are SHA-256 checked using `.orchestrator/scripts/tmux-checksums.sha256`; pnpm installs the frozen
lockfile; the Node base image is digest-pinned. Add new tmux versions to that checksum file and the
CI matrix together. Checks run with `LC_ALL=C` to catch locale-dependent machine-output bugs. The script builds
images tagged `ttt-verify:tmux-VERSION` through `compose.yaml`, with `init: true` and no host mounts.
`TMUX_VERSION` is the only Compose build argument (default `3.4`); `run --rm` removes test containers.
Builds download dependencies; test containers have normal network access, so live-harness checks can run in them.
User config, `.git`, host dependencies, and build/scratch output are excluded by `.dockerignore`.
All generated files and private tmux servers stay in disposable containers; Docker retains images
and build cache for subsequent runs. CI runs the same script; release verification reuses that workflow.
The required `check` job aggregates the matrix and succeeds only when every version passes.

The verify image includes the minimal vendored density auditor and checksum-pinned `scc` executable.
`check:code` runs `.orchestrator/scripts/check-test-share.mjs`, which reads
`agent-loader codebase-audit report --dir PATH --format=json` for each path of each package group in its `LIMITS` map
and fails when a group's test code exceeds its limit (DEC-127 and its 2026-11-11 addendum). The `core` group
(`packages/board`, `cli`, `migrations`, `tmux`) has a 20% limit; packages outside the map are not counted until they get a group.
Migration SQL is not counted, so the host and the verify image report the same number;
then jscpd with the copied harness configuration. Keep tests few and scenario-based: one test per behavior a
user or package depends on, with real files, SQLite, daemons and private tmux servers at those boundaries. Its source/dependency hashes and local-only provenance are recorded under
`.orchestrator/vendor/density/`. Clean verification does not need the external harness checkout.

`pnpm run check:load` runs the ACC-35 storage workload (`packages/cli/tests/load.test.ts`, via `vitest.load.config.ts`):
0/10,000/100,000 messages, 2,000/20,000 unread backlog, twelve writers, one held reader. It needs a few minutes, so
`pnpm run check` excludes it and the container check runs it once after `check`. It writes sizes, query plans and
latencies to `.orchestrator/tmp/storage-load-*/result.json`; it asserts plans, WAL reuse, bounds and preserved history,
never latency beyond the five-second response budget. The file still counts toward the test share.

For repeated focused tests, `dev-test` runs a prepared image with only the live source, tests, scripts and root
configuration bind-mounted. Dependencies, build output and scratch space stay in the image, so the host
repository and host `node_modules` stay untouched. Start it once, then repeat commands through `exec`:

```sh
docker compose up -d dev-test
docker compose exec dev-test pnpm exec vitest run packages/cli/tests/recovery.test.ts
docker compose exec dev-test pnpm run typecheck
docker compose down
```

`DEV_TEST_IMAGE` selects a different prepared image (for example a locally built full-gate image) without
changing the default `ttt-verify:tmux-<version>` tag. Rebuild the image
and rerun `up -d dev-test` after a manifest or lock change. The `verify` service remains the clean,
no-host-mount check.

The product stage installs the checksum-pinned pnpm release archive because Node 26 does not bundle Corepack.
Test execution sets `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` after the frozen build so runs stay fast and repeatable; build-time
checks remain enabled. The exact tsdown 0.23.2 release-age exception is recorded in `pnpm-workspace.yaml`.

The package `bin` points at `src/ttt.ts`, so `pnpm add -g .` in `packages/cli` puts a `ttt` on your PATH
that runs the current source. Edit, save, run: no build. `publishConfig.bin` swaps to `dist/ttt.mjs` for
`pnpm pack` and publishing.

`pnpm build` uses tsdown (`packages/cli/tsdown.config.ts`) for the single public CLI, the internal store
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
   gate. `read --gui` marks the pane so notifications are suppressed there.
4. After a committed claim the CLI adopts the resolved identity, stamps `@ttt_agent` on its pane, then
   mirrors unread counts into `@ttt_unread` badges for every non-read-only command.
5. A chat ID from `settings.chats` decides first: a bound chat is its teammate, with no tmux call; an
   unbound chat exits 2 naming `ttt join`. The pane is never used for a chat. `ttt join` writes the
   binding in one non-retained writer operation and never touches the pane binding.
6. Only a caller with no chat ID uses the registered pane, verified through `Identity.evidence` (server
   generation, session object, pane membership) before any request. With neither, exit 2. `ttt hook`
   resolves the same way, reads the `notices` query and prints names, counts and IDs only, or the join
   reminder for an unbound chat.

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
`.orchestrator/tmp/run`: scratch homes, daemon sockets and private tmux sockets stay in the ignored repository
folder, never `/tmp`, and scratch folders never see this checkout as their git root. The longest test socket path
(a fake Codex control socket under a scratch home) is 104 bytes on the host checkout and 90 in the container,
below the 108-byte Unix limit; a deeper checkout path would need a shorter `TMPDIR`.
Tests that need tmux start a private server socket: `packages/tmux/tests/tmux.test.ts` (the package
adapter) and `packages/cli/tests/e2e.test.ts` (the real CLI from source with the environment tmux gives
a process inside a pane (`TMUX`, `TMUX_PANE`, plus a temp `TTT_HOME` with `notifySeconds: 1`), asserting
on `capture-pane` output and the SQLite store). Neither touches your own tmux session. The CLI e2e declares
a `shell` harness in its settings file (`bin sh`, a prompt regex), so its opens never depend on the
machine's `harnesses` section, and covers the seat model end to end (a second pane becomes WINDOW-N;
a window with no registered agent is an unknown target; mail queued before registration arrives once).

## Adding a setting

1. Add the field to `Settings` and `defaultSettings()` in `packages/cli/src/settings.ts`.
2. Add its key to the matching `section(...)` known-key list and read it with `int`/`text_`.
3. Thread it to its consumer through `Context` (or `TmuxOptions` if it belongs there).
4. Document it in the README table. Cover it in the command scenario that reads it, not a unit test.

## Adding a command

1. Write the handler in the command file that owns that flow (or a new `commands/<name>.ts`).
2. Register it in `COMMANDS` in `main.ts` and add a line to `USAGE`.
3. Parse arguments with `parseCommandArgs` (`node:util` parseArgs, strict) and `splitAtTerminator` when the
   command takes a `-- body`.
4. Cover it in a workflow scenario in `packages/cli/tests/e2e.test.ts` or `commands.test.ts`. Add no unit test a scenario already proves.

## Adding a tmux verb

1. Write `commands/tmux/<verb>.ts` as a `TmuxVerb`.
2. Register it in `VERBS` in `commands/tmux/index.ts` and add it to `TMUX_USAGE`.
3. Cover it in `packages/tmux/tests/tmux.test.ts` or the CLI e2e. Verbs starting with `_` are
   internal hook entries and stay out of the usage list.

## Adding a schema version

1. Edit `packages/board/src/schema.ts` and generate one new dated migration folder in
   `packages/board/migrations/` with `drizzle-kit generate --dialect sqlite --schema ./src/schema.ts --out ./migrations --name NAME`
   (run from `packages/board`, in the verification container). Never edit a released migration. The
   `db:generate` script wipes the folder and rebuilds `initial`; do not use it for an upgrade.
2. In `packages/board/src/database.ts`, bump `SCHEMA_VERSION` and `READER_VERSION` (now 8), set
   `SCHEMA_DIGEST` to the new migration's SHA-256 and keep the older digest in `MIGRATION_DIGESTS`. The
   store refuses to start when the packaged digests differ.
3. The daemon applies the missing migrations to an older store on start, in one immediate transaction.
   Readers stay strict: a store newer than the code is a hard error (`STORE_NEWER`). No fallbacks.
4. Cover the upgrade in a scenario: open a store at the previous version, start the daemon, check the data
   and the new version. Old JSON `boards/` trees are `ttt migrate` input, not a schema step.

## tmux verb files

- `packages/cli/src/context.ts` builds the `Context`. An unstamped caller's default name is the
  window name when no live agent in the session has it, else `WINDOW-N` (`defaultName`; naming
  only, no routing meaning). A committed claim stamps the pane (`adoptClaims`); `Context.claimed`
  says this run registered it. `whoami` and `read --count` call `ensureRegistered` (`commands/messages.ts`),
  which binds an unbound pane through the `register` operation (no message, cancel or receipt row;
  never retained, so repeating it is a no-op). `requireAgent`/`agentIn` resolve a name to
  `Agent = { window, seat }` through `resolveAgent`: the pane stamped NAME in the session, nothing
  else; a window name is never an agent.
- `commands/tmux/target.ts` holds the shared pane truth: `requireSession`, `resolveAgentTarget`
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
- `packages/cli/src/harnesses.ts` owns the harness settings: `HarnessSettings` (`declared`,
  `defaultName`, `source`), `ResolvedHarness` (`name`, `bin`, `ready`, `limited?`, `note?`), `shippedHarnesses`
  (no `harnesses` section: every preset allowed, no default), and `parseHarnesses` (only declared
  names allowed; `bin`/`ready` required without a preset; exactly one `default: true`; overriding
  `ready` drops the preset's note; `limited` is a placeholder — parsed and carried, matched nowhere
  yet, until each harness's out-of-tokens screen line is captured from a real limited pane). `settings.ts` parses the section into `Settings.harnesses` and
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
  skill installs, read-only (`skill-status.ts` walks `~/.agents/skills`,
  `~/.claude/skills`, `~/.codex/skills`, `~/.config/opencode/skills`, `~/.cursor/skills`,
  `~/.gemini/skills`, `~/.copilot/skills`): ok when a copy or symlink matches the binary version,
  warn on stale versions (fix: `npx skills update ttt` for copies, update the checkout for
  symlinks), broken links, and no install at all. ttt never installs skills, never prompts, and
  never writes to agent directories; the tarball ships `skills/ttt/SKILL.md` (`files` + `prepack`),
  and that is the whole story.

## Structure

- `packages/board/src/operations/` keeps one operation per file: mailbox, identities, queries, waits,
  notices, layouts. `schema.ts` and `database.ts` own the generated store.
- `packages/tmux/src/` is one class per file composed by the `Tmux` root; `inventory.ts` also owns the tree
  parsers.
- `packages/cli/src/commands/inbox.ts` keeps the read side and its formatters together. The formatters have
  one caller; moving them out would shred the flow.
- Shared helpers live with their owner: `winnersByName` beside `compareWindowIds` in `@ttt/tmux`,
  `readdirRecursive` and `isErrno` in `@ttt/board`, `messageTags` local to the inbox formatters.
- Test tmp roots stay per-package. Sharing fixtures across packages would couple owners for a few lines.

## Release

Releases are owner-gated in two steps: publishing a GitHub Release (tag `vX.Y.Z`, matching
`packages/cli` version) runs `.github/workflows/release.yml`, which verifies version sync and the
tag's exact checkout SHA, runs the full containerized tmux verification matrix, then *stages* the
package on npm via OIDC trusted publishing. A maintainer then approves it
(`pnpm stage approve <id>` with 2FA, or the Approve button on npmjs.com) and only then does the version
go live. Merging to `main` never publishes; neither does a bare tag push without a release. Prereleases
are skipped by the workflow and never reach npm. The trusted publisher entry is stage-only on purpose:
CI can stage, only humans can ship. First-ever publish is manual
(the package must exist before a trusted publisher can be attached):
`pnpm --filter @tasarren/ttt publish --access public` from a clean checkout, then attach the trusted
publisher (repo `tasarren/ttt`, workflow `release.yml`, no environment) on the package page. Never
publish from a dev machine after that.

`@tasarren/tmux` is pack-ready (own tsdown build, `pnpm pack --dry-run` proves the tarball) but has
no release path yet: the release workflow is not extended, and nothing goes to npm from this
branch. Its `prepack` copies `docs/tmux-api.md` as the package README, so that file *is* the
published README — keep it a reference.

One version, three places: `packages/cli/package.json` is the single source;
`packages/cli/src/version.ts` (generated; inlined into the bundle, which has no package.json next
to it) and the `skills/ttt/SKILL.md` frontmatter must match it. `pnpm run version:check` (part of
`pnpm run check`) asserts this; `pnpm run version:sync` rewrites them after a bump.

```sh
pnpm run check
# bump packages/cli version, merge via PR, then press Publish on a GitHub Release
# (or: gh release create vX.Y.Z --generate-notes)
```

Local tarball check (no registry involved):

```sh
cd packages/cli
pnpm pack --dry-run             # asserts dist/ttt.mjs + README + LICENSE land in the tarball
pnpm pack                       # tasarren-ttt-<version>.tgz with bin -> dist/ttt.mjs
pnpm add -g ./tasarren-ttt-*.tgz  # install the tarball anywhere
```

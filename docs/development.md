# Developing ttt

## Layout

```
packages/
  tmux/        @ttt/tmux        the tmux adapter, one class per file: runner, context (identity),
                                inventory, sessions, windows, panes, input, screen, options, hooks,
                                profile, setup, composed by the `Tmux` root
  board/       @ttt/board       the message board on disk: messages, receipts, locks, notification markers
  migrations/  @ttt/migrations  offline JSON import and retained legacy schema steps until CLI cutover
  cli/         @tasarren/ttt    the `ttt` bin: settings, argument parsing, commands, output
  ui-lib/      @ttt/ui          Vue components, UI contracts, and Histoire stories
  webapp/      @ttt/webapp      desktop Vue SSR/client, Pinia, routing, xterm, HTTP/SSE contract
```

Ownership rules:

- `@ttt/board` never imports tmux. Delivering text is a callback the CLI passes in
  (`board.deliverNotification(target, token, deliver)`, `board.deliverUrgent(message, recipient, deliver)`).
  Its `unreadCounts()` is a lock-free read of the `state/<name>.unread.json` counters, feeding the
  CLI's badge mirror.
- Badges live in the CLI (`packages/cli/src/badges.ts`), the only place holding both board and tmux.
- `@ttt/migrations` orchestrates `@ttt/board` over a session root and owns the version ledger
  (`state/schema.json`). Steps are idempotent; unknown newer versions are a hard error, never a fallback.
- Foundation store: `@ttt/board` owns `src/schema.ts`, `src/database.ts` and generated `migrations/`,
  exported beside the JSON `Board`. `openWriter` initializes the eleven-table schema and metadata in one
  immediate Drizzle transaction; `openReader` cannot create or initialize a store. Callers hold home ownership.
  Both validate the packaged SQL digest and refuse incompatible stores. Synchronous `write` callbacks return
  `{value, changed}` to update the newer-write counter atomically; `read` callbacks enforce `query_only`.
  Transaction handles must not escape callbacks. `pnpm --filter @ttt/board run db:generate` regenerates the
  unpublished initial migration inside the assigned verification container; update `SCHEMA_DIGEST` with it.
  `MailboxOperations` holds that database and a validated config revision. Its `execute` validates immutable
  requests, commits mailbox effects with exact retained results, and replays without fresh effects. `query`
  supplies receipt-neutral peek/inbox/status/thread pages. `lookup` observes retained results only;
  `bodyChunk` returns bounded immutable bytes for oversized history. `settleExpired` separately changes at most
  100 overdue unread receipts. Request/result declarations and decoders live in `src/operations/`.
  Existing consumers keep JSON exports
  until switched; TASK-30 removes unused old paths.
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
  The library does not replace the existing `ttt migrate` command yet; public flag/prompt wiring and
  installed-upgrade integration follow their assigned tasks. Board never imports migrations.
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
  parsing; start/restart retain a semantic effective-settings revision from the sole environment boundary.
- Local `config show` / `config validate` dispatch before any tmux or daemon context. They reuse
  `resolveSettings`; diagnostics do not write config or initialize a home. Runtime config uses
  `config.jsonc` before `config.json`, rejects a malformed selected file, and ignores old settings files.
  Running daemons retain their revision until restart. Changed revisions reject new admission while
  exact retained replay and result-only inspection remain available.
- `@ttt/tmux` never reads settings or the board. It takes `TmuxOptions` and an injectable command
  runner — the only injection point. Every failure surfaces as a typed `TmuxError` over the closed
  `TmuxFailure` vocabulary (`no_server`, `no_session`, `no_target`, `pane_dead`, `bad_option`,
  `no_client`, `timeout`, `unknown`); options are written with explicit targets, never `-g`. It owns
  the `@ttt_*` option names (`UserOption` in `options.ts`); nothing else spells them.
- Application `process.env` reads live in `packages/cli/src/settings.ts` (`TTT_HOME`, `TMUX_PANE`).
  Application code receives typed options; tests and verification may set isolated child environments.
- `packages/cli/src/context.ts` is the composition root: it resolves settings, detects the tmux context,
  and constructs one `Tmux` and one `Board` per invocation. Commands are `(argv, ctx) => Promise<void>`
  and are dispatched from a single map in `main.ts`.
- `packages/cli/src/tmux-context.ts` is the second composition root, for `ttt create` and `ttt tmux`: no
  board, no sender identity. `--session NAME` alone is accepted and `--from` is rejected; running
  outside tmux is fine. `main.ts` routes `create` and `tmux` before `createContext`; their targeted help bypasses settings and tmux detection.
- `packages/cli/src/web.ts` composes the localhost Hono host with CLI-owned settings/layouts,
  observational board reads, and tmux. `packages/webapp` owns the SSR renderer, hydrated Vue app,
  terminal UI, and OpenAPI transport contract. Each SSR request gets its own Pinia and router.
  `/api/events` sends revision invalidations; route state is fetched in pages of 50. `/api/terminal`
  streams only the selected window through `@ttt/tmux`'s control client. `/api/input` posts keys.
  Board observation never settles expiry or updates receipts. JSONC writes check ETags under a
  directory lock, validate through the CLI parser, then rename atomically. No SQLite or file moves.
- Session records (`~/.ttt/sessions/<S>/session.json`, written by setup, read by doctor) live in
  `packages/cli/src/session-record.ts`, outside the boards on purpose.
- Layouts live in `packages/cli/src/layout.ts` (schema, parser, file io — every error names file
  and path). `LayoutPane.agent` is `true` (the window's main agent, at most one) or a string (a
  second agent's name, checked with `assertName`, never a window's name — `seats agent "X" twice`);
  `title` is a helper-pane title, refused on an agent pane.
  `commands/tmux/build.ts` builds a layout into a session: panes in file order, each extra pane
  split from the pane created last so `pane_index` follows the file (the saved `layout` string binds
  cells by index); the `agent` panes are stamped (main agent, or the named second agent) — a window
  whose panes mark none is built unregistered;
  `title` stamps `@ttt_title`; `setup.ts` validates each pane's `harness` against the declared
  harnesses before building (exit 2 naming the pane); the shorthand `{ "name": "X" }` parses as one
  shell agent pane.
  `save.ts` captures (`savePane` emits `@ttt_title` as `title`; without `@ttt_command` the launch line comes from the process tree via `ps -e`, saver subtree excluded, `source: "tree"`), `restore.ts` restores and lists.
  `createSession` in `commands/tmux/setup.ts` is the shared flow; the placeholder window
  `ttt-setup` exists only until the layout's windows are up. Layout parsing is covered by
  `packages/cli/tests/layout.test.ts`.
- One operation lives in one file. `commands/send.ts` holds `send`, `broadcast`, and `reply` because they
  share the same `deliver` flow; `commands/inbox.ts` holds the read side and its formatters;
  `commands/cancel.ts` owns the sender's retract flow over `board.cancel` and `board.messagesByReplaceKey`.

## Toolchain

CI selects Node and pnpm versions; local development uses Corepack/pnpm. Source is strict,
erasable ESM TypeScript; relative imports use `.ts` specifiers and run directly under Node's type
stripping. No enums, namespaces, or parameter properties.

```sh
pnpm install
pnpm run typecheck   # server and UI TypeScript projects
pnpm run lint        # eslint (stylistic + typescript-eslint strict, copied from the harness workspace)
pnpm run check:code  # density report and zero-threshold duplicate detection
pnpm run test        # node --test packages/*/tests/*.test.ts
pnpm run build       # CLI, tmux library, Vue UI library, and Webapp client/SSR
pnpm run check       # all of the above, in order
pnpm run verify:packed # inspect tarball and run CLI E2E + hook-path regression against it
pnpm ttt --help      # run the CLI from source
pnpm --filter @ttt/ui stories # Histoire components and page previews
pnpm web             # localhost Hono/Vite development host
pnpm web:start       # localhost host with built client/SSR output
```

## Dev loop

Reusable maintenance and verification scripts live in `.orchestrator/scripts/`. Scratch files,
audit logs, downloads, and disposable checkouts belong in the ignored `.orchestrator/tmp/` directory.
Release roadmaps live in `.orchestrator/plans/`. Record user-facing changes in root `CHANGELOG.md`.
CI uses the same multi-stage Docker verification as local release checks: Node `26.12.1`, pnpm
`12.15.0`, and a tmux matrix covering `3.2` (supported minimum), `3.4` (Ubuntu runner baseline),
and `3.8` (current upstream release). Each version runs the full workspace check and packed tests.

```sh
sh .orchestrator/scripts/verify-container.sh       # entire CI matrix, Docker only required
sh .orchestrator/scripts/verify-container.sh 3.4   # reproduce one matrix job
TMUX_VERSION=3.4 docker compose build verify       # build without running checks
TMUX_VERSION=3.4 docker compose run --build --rm verify # build + check one version
```

`Dockerfile` has `base`, `tmux-build`, `dependencies`, `verification-inputs`, and `verify` stages. Tmux release archives
are SHA-256 checked using `.orchestrator/scripts/tmux-checksums.sha256`; pnpm installs the frozen
lockfile; the Node base image is digest-pinned. Add new tmux versions to that checksum file and the
CI matrix together. Checks run with `LC_ALL=C` to catch locale-dependent machine-output bugs. The script builds
images tagged `ttt-verify:tmux-VERSION` through `compose.yaml`, with `init: true` and no host mounts.
`TMUX_VERSION` is the only Compose build argument (default `3.4`); `run --rm` removes test containers.
Builds download dependencies; test containers run without external networking (`network_mode: none`).
User config, `.git`, host dependencies, and build/scratch output are excluded by `.dockerignore`.
All generated files and private tmux servers stay in disposable containers; Docker retains images
and build cache for subsequent runs. CI runs the same script; release verification reuses that workflow.
The required `check` job aggregates the matrix and succeeds only when every version passes.

The verify image includes the minimal vendored density auditor and checksum-pinned `scc` executable.
`check:code` runs `agent-loader codebase-audit report --format=json` and jscpd with the copied harness
configuration. Its source/dependency hashes and local-only provenance are recorded under
`.orchestrator/vendor/density/`. Clean verification does not need the external harness checkout.

For repeated focused tests, `dev-test` runs a prepared image with only the live source, tests, scripts and root
configuration bind-mounted. Dependencies, build output and scratch space stay in the image, so the host
repository and host `node_modules` stay untouched. Start it once, then repeat commands through `exec`:

```sh
docker compose up -d dev-test
docker compose exec dev-test sh .orchestrator/scripts/verification/foundation-store/source-tests.sh packages/cli/tests/recovery.test.ts
docker compose exec dev-test pnpm run typecheck
docker compose down
```

`DEV_TEST_IMAGE` selects a different prepared image (for example a locally built full-gate image) without
changing the default `ttt-verify:tmux-<version>` tag. The container has no external network. Rebuild the image
and rerun `up -d dev-test` after a manifest or lock change. The `verify` service remains the clean,
no-host-mount check.

The product stage bootstraps the checksum-verified pnpm release because Node 26 does not bundle Corepack.
The separate historical-fixture stage retains Node 24.11.0, explicit Corepack pnpm 11.24.0 and each fixture's
frozen lockfile. It prepares dependencies and generated imports without running experiments. Offline test
execution sets `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` after the online frozen build; build-time checks
remain enabled. The exact tsdown 0.23.2 release-age exception is recorded in `pnpm-workspace.yaml`.

For checks on an already configured development host:
`verify-candidate.mjs [NODE]` checks a fresh snapshot of current tracked/unignored files;
`verify-packed.mjs [NODE]` accepts a different Node executable for minimum-runtime checks;
`verify-upgrade.mjs CANDIDATE_BIN [NODE]` downloads the integrity-checked `0.1.3` artifact and
rehearses all-board migration, receipt preservation, re-seating, and backup restoration.
All three keep evidence under `.orchestrator/tmp/`; they never publish or change repository refs.

The package `bin` points at `src/ttt.ts`, so `pnpm add -g .` in `packages/cli` puts a `ttt` on your PATH
that runs the current source. Edit, save, run: no build. `publishConfig.bin` swaps to `dist/ttt.mjs` for
`pnpm pack` and publishing.

`pnpm build` uses tsdown (`packages/cli/tsdown.config.ts`) for the single public CLI, the internal store
module and the daemon worker (`dist/daemon-worker.mjs`, a separate build beside `dist/ttt.mjs`). Store
and worker code bundle Drizzle. Generated Board SQL/snapshot assets ship under the package's
`migrations/` directory and resolve relative to the module, not the caller's working directory. Packed
verification checks the exact asset inventory, opens the actual store and starts/stops the packed daemon outside the
checkout.

Verify inside your own session with `ttt`, not with ad-hoc tmux servers: `.orchestrator/scripts/`
holds `verify-wait.sh`, `verify-seats.sh`, `verify-create.sh`, `verify-teammate-flow.sh`, and
`verify-furniture.sh`, run
from inside the
live ttt session (`bash .orchestrator/scripts/verify-wait.sh`). They exercise the real verbs end
to end, take an optional harness name (default: the settings' default), prefix their
windows with `V-`, and clean up after themselves via a trap.

## How a normal send flows

1. `commands/send.ts` resolves the target windows (lowest id wins on duplicate names; the caller's
   own name is `refusing to send a message to yourself`), reads the body, and calls `board.send`.
2. `board.send` writes `messages/<day>/<id>.json`, appends the thread index, then under each recipient's
   mailbox lock writes an `unread` receipt, bumps the unread counter, supersedes older messages with the
   same `--replace` key, and creates a notification marker (`state/<recipient>.notification.json`,
   carrying that target's resolved delay) if none is live. It returns the new markers.
3. For each marker the CLI spawns a detached copy of itself:
   `ttt --session S --from ttt _notify --target T --token K`.
4. The child heartbeats the marker through the batching window, then (if the token still matches) pastes
   the one-line summary into the target's seat -- resolved by `resolveAgent` in
   `packages/tmux/src/panes.ts`: the pane stamped `@ttt_agent=NAME` anywhere in the session, else the
   first pane of the window called NAME, so an unregistered window still receives -- and marks the
   receipts notified. A pane stamped `@ttt_gui=1` (`read --gui` seats a GUI app whose console has no
   reader) swallows the paste instead: the marker is cancelled with no re-arm, receipts stay unread and
   unnotified, and `pushUrgent` skips that seat the same way. A newer marker means a
   newer child owns the burst; the old one exits silently. A failed paste cancels the dead token and re-arms
   a live notifier.
   The optional `deliverNotification` preparation callback waits for screen quiet after batching,
   outside the mailbox lock. Delivery then rechecks the token, fresh receipts, and presence under
   the lock; the actual paste skips the already-completed quiet gate.
5. `main.ts` runs `syncBadges(ctx)` for every non-read-only command (`packages/cli/src/badges.ts`).

Context creation registers the caller's pane on any `ttt` run from inside tmux (never under
`--from`): `registerSeat` stamps `@ttt_agent=NAME` — the window name when
this is the window's first pane and the name is free, else `WINDOW-N` from `generateSeatName`
(lowest N avoiding live windows, live stamps, and mailboxes on disk) — and clears only the same
name elsewhere. Best-effort: a failed stamp never fails the command. Commands under
`--session`/`--from` never register.

## Blocking reads (`--wait`)

`--wait` on `send`/`reply`/`broadcast` blocks until something lands in that thread; `read --wait`
blocks until anything unread arrives. The loop lives in `packages/cli/src/wait.ts`, the send-side
plumbing (`awaitReply`, `refuseMutualWait`) in `commands/send.ts`, presence in `board.ts`
(`announcePresence`, `presence`, `presenceUnlocked`).

- The waiter arms `fs.watch` on `mailboxes/<name>/` first, then writes its presence file
  `state/<name>.waiting.json` (`{ pid, since, expect: "any" | { threadId } }`) — under the mailbox
  lock, cancelling any pending batch marker, so a sleeping notifier exits silently — then scans the
  mailbox once — no lost-wake-up window. A 2 s poll is the inotify safety net; the file is
  withdrawn in `finally`, and SIGINT/SIGTERM share the timeout's abort path. A wait longer than
  half the presence TTL re-announces (`PRESENCE_STALE_AFTER_MS`, exported for the loop in `wait.ts`).
- `board.send` checks presence under the recipient's mailbox lock: a live pid (`kill(0)`) younger
  than 10 minutes means direct delivery — no notification marker, no paste, and the receipt notes
  `(NAME waiting: delivered directly)`. Otherwise the stale presence file is removed and the normal
  path runs, so a crashed waiter's mail is still delivered by the notifier; nothing is lost.
- Delivery time re-checks presence, both for batches (`deliverNotification`) and urgent pastes
  (`deliverUrgent`): when a live waiter sees the fresh mail (`waiterSees` — any wait sees any mail,
  a thread wait only its thread), the paste is skipped, the marker is dropped, and the receipts
  stay unread and unnotified; the next send re-arms if the waiter leaves without reading. A
  mismatched waiter (waiting on another thread) still gets the paste. At announce time the marker
  is already cancelled, so this catches mail sent between announce and delivery.
- `board.send` returns `waiting: string[]` for the queued-line suffix; `refuseMutualWait` turns a
  mutual wait (target waiting on a thread you participate in) into exit 1 — and an urgent to an
  all-waiting audience simply has nobody to paste to (`send.ts` skips `pushUrgent`). `ReadOptions.only`
  restricts a read to given ids, so only the awaited reply is marked read.
- Empty `read --wait` calls ramp up. Without an explicit `--timeout`, `Board.waitTimeout` reads the
  streak file `state/<name>.wait.json` (`WaitStreak`: `{ emptyStreak, updatedAt }`, refreshed under
  the mailbox lock) and returns `min(wait.seconds + WAIT_RAMP_STEP_S * emptyStreak, wait.maxSeconds)`
  (60 s per step, so 120, 180, 240, 300 with defaults); a streak older than the cap starts over at
  base. After the wait, `noteWait(senderName, timedOut)` deletes the streak on arrival, extends it
  on a timeout, and resets it on interrupt; corrupt files count as no streak. `inbox.ts` prints the
  stderr line `ttt: waiting 180s after 1 empty wait; any arrival resets it` on ramped waits only.
  `send --wait`/`reply --wait` (`awaitReply`) never touch the streak: they await one thread, not
  idleness. After `wait.maxIdle` (default 5) consecutive empty waits, the next `read --wait`
  without `--timeout` exits at once (exit 0) with an idle instruction addressed to the waiting
  agent (`... End your turn here. Do not run ttt read --wait again. ...`) instead of waiting —
  unless mail is already unread, which falls through to the wait and arrives immediately. The
  streak stays on an idle exit, so a re-run exits at once too; explicit `--timeout` waits bypass
  the cap but still extend the streak.

`--urgent` skips the marker: the CLI pastes a one-line urgent notification right away through
`board.deliverUrgent` (unless the recipient waits and sees it — then the wait delivers), which marks
the receipt notified but leaves it unread. The body and reply instructions are retrieved by `ttt read`,
never pasted. `Input.sendText` uses bracketed paste when the receiving application enables it.

## Tests

`node:test`, no framework. Unit tests inject a fake tmux runner or a temp `sessionRoot`.
Two e2e suites, each on its own private tmux server socket: `packages/tmux/tests/e2e.test.ts`
(`tmux -L ttt-tmux-e2e-<pid>`, the package verbs) and `packages/cli/tests/e2e.test.ts`
(`tmux -L ttt-e2e-<pid>`, the real CLI from source with the environment tmux gives a process
inside a pane (`TMUX`, `TMUX_PANE`, plus a temp `TTT_HOME` with `notifySeconds: 1`), asserting on
`capture-pane` output and board files). Neither touches your own tmux session. The CLI e2e declares
a `shell` harness in its settings file (`bin sh`, a prompt regex), so its opens never depend on the
machine's `harnesses` section, and covers the seat model end to end ("delivery targets the seat: a
stamp, else the first pane; a second pane becomes WINDOW-N, never the window's name").

## Adding a setting

1. Add the field to `Settings` and `defaultSettings()` in `packages/cli/src/settings.ts`.
2. Add its key to the matching `section(...)` known-key list and read it with `int`/`text_`.
3. Thread it to its consumer through `Context` (or `TmuxOptions` / `BoardOptions` if it belongs there).
4. Document it in the README table and cover it in `settings.test.ts`.

## Adding a command

1. Write the handler in the command file that owns that flow (or a new `commands/<name>.ts`).
2. Register it in `COMMANDS` in `main.ts` and add a line to `USAGE`.
3. Parse arguments with `parseCommandArgs` (`node:util` parseArgs, strict) and `splitAtTerminator` when the
   command takes a `-- body`.
4. Cover it in `e2e.test.ts` if it touches tmux, otherwise in a unit test.

## Adding a tmux verb

1. Write `commands/tmux/<verb>.ts` as a `TmuxVerb`.
2. Register it in `VERBS` in `commands/tmux/index.ts` and add it to `TMUX_USAGE`.
3. Cover it in `packages/tmux/tests/e2e.test.ts` or the CLI e2e. Verbs starting with `_` are
   internal hook entries and stay out of the usage list.

## Adding a schema version

1. Append one step in `packages/migrations/src/steps/` and register it in `manifest.ts`. The steps so
   far: `rebuild-thread-index` v4→5, `build-unread-index` v5→6, `drop-pane-registry` v6→7 (deletes
   `state/panes.json`, the pre-tagging pane registry). Bump `CURRENT_SCHEMA_VERSION` (7) and
   `BOARD_VERSION` together.
2. Steps are idempotent and rerunnable. They count first for `--dry-run` and write only on a real run.
3. Readers stay strict: unknown newer versions are a hard error pointing at `ttt migrate`. No fallbacks.
4. Record the ledger in `state/schema.json` and cover the step in `migrations.test.ts` (dry-run counts,
   idempotent rerun, newer-than-code refusal).

## tmux verb files

- `packages/cli/src/context.ts` builds the `Context`. `registerSeat` (first `ttt` run from a pane,
  any command) stamps the pane: already stamped -> keep the name; the window's first pane and a
  free name -> the window's name; else `WINDOW-N`, lowest N not a live window, a live stamp, or a
  mailbox on disk. `Context.windowName` is the caller's window, `Context.claimed` says whether this
  run did the stamping (the `(registered now as NAME ...)` pane line in `whoami`). `requireAgent`
  resolves a messaging target to `Agent = { window, seat }` via `agentIn` (`resolveAgent`: a stamp
  anywhere in the session, else the window's first pane); `isSelf(ctx, name)` compares names, so a
  second agent may message its window's main agent.
- `commands/panes.ts` is `ttt panes [--window NAME] [--json]`: one `PaneRow` per pane (`index`,
  `pane`, `agent` (the stamp, or the window name when the pane is the seat), `seat`, `registered`,
  `runs` (harness, else title, else command), `dead`).
- `commands/tmux/target.ts` holds the shared pane truth: `requireSession`, `resolveAgentTarget`
  (any NAME: its seat via `resolveAgent`, so an unregistered window resolves to its first pane),
  `resolvePaneTarget` (`parsePaneAddress`: NAME -> seat, NAME.N -> `pane_index`, %id; `agent` is
  the agent seated there if any), and `requireTypable` (the two refusals: dead pane,
  `synchronize-panes` on).
- `lifecycle.ts` is create/close/rename/respawn; `typing.ts` is type/press/interrupt; `screen.ts`
  is wait/popup/flash. The interactive setup wizard lives in `setup.ts`. Pastes go through
  `Input.sendText` (`@ttt/tmux`), which waits for 2 s of screen quiet first
  (`Screen.waitForQuiet`, hashes only, 15 s cap, urgent skips it) so a notification never
  clears a line a human is typing in.
- `normalize-window.ts` (the hook verb) pins the profile on a new window and, when tmux named the
  window itself, renames it `W-N` — `FURNITURE_STEM` in `names.ts` and `isScratchName`, the one
  shape `broadcast --all` skips. Lowest free N against live
  windows and mailbox directories. It never stamps.
- `packages/cli/src/harnesses.ts` owns the harness settings: `HarnessSettings` (`declared`,
  `defaultName`, `source`), `ResolvedHarness` (`name`, `bin`, `ready`, `limited?`, `note?`), `shippedHarnesses`
  (no `harnesses` section: every preset allowed, no default), and `parseHarnesses` (only declared
  names allowed; `bin`/`ready` required without a preset; exactly one `default: true`; overriding
  `ready` drops the preset's note; `limited` is a placeholder — parsed and carried, matched nowhere
  yet, until each harness's out-of-tokens screen line is captured from a real limited pane). `settings.ts` parses the section into `Settings.harnesses` and
  carries `Settings.path` (the caller's `PATH`) so `doctor` can find binaries.
- `lifecycle.ts` resolves what a pane runs: `withBareValues` (a lone `--harness` or `--pane` is a
  flag, not a value), `resolveProgram`/`pickHarness` (default or declared harness, the exact refusal
  lines), `pickWindow`/`takenNames` (a new name avoids live windows, live stamps, and mailboxes), and
  `awaitReady` (harness regex or `--ready`, visible screen only). `create --pane` seats
  a second agent (`@ttt_agent=NAME` on its own pane), regardless of whether it runs a shell,
  harness, or custom command. `create --window` always stamps its main agent; existing windows
  are refused without restarting. Harnesses additionally stamp `@ttt_harness` and commands
  stamp `@ttt_command`. Shells reject readiness flags. Global identity overrides that match
  the detected identity warn once on stderr; matching session-only overrides on create/tmux
  do the same. Overrides remain honored and never register a pane.
- `names.ts` owns window names: `MAX_WINDOW_NAME` (12, fits the bar), `checkWindowName` (charset
  plus the length error), `generateWindowName` (`<STEM>-N` from the resolved harness or `SHELL` for create, `W` for the normalization hook,
  lowest N free of live windows *and* mailbox directories — a reused name would silently inherit an
  old inbox), `generateSeatName` (second agents: `WINDOW-N` counting from 2 — the window's own name
  is seat 1), and `mailboxNames`.
- `doctor`'s window findings (`windowFindings(window, historyLimit, live)`) report unregistered
  windows (`ok window X: unregistered: pane 1 receives until something there runs ttt` —
  information, no fix), a second agent's stamp colliding with a window name (`warn window X: pane
  %id is stamped @ttt_agent=Y, also the name of window @id; messages to Y land here, not there`),
  twin stamps (`warn window X: panes %a and %b are both stamped @ttt_agent=Y; the first wins`),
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

## Structure audit (2026-09 cleanup)

Source is ~5,030 lines across the four packages.

- `packages/board/src/board.ts` (809 lines) is intentionally large: one cohesive board
  owner covering send/read/ack/notify/schema/prune/thread-index. Split
  only on unrelated reasons to change, never on length alone.
- `packages/tmux/src/` (1,286 lines, 14 files) is one class per file composed by the
  `Tmux` root; largest is `inventory.ts` (186 lines), which also owns the tree parsers.
- `packages/cli/src/commands/inbox.ts` (264 lines) keeps the read side and its
  formatters together. The formatters have one caller; moving them out would shred
  the flow.
- Shared helpers live with their owner: `winnersByName` beside `compareWindowIds`
  in `@ttt/tmux`, `readdirRecursive` and `isErrno` in `@ttt/board`, `messageTags`
  local to the inbox formatters.
- Test tmp roots stay per-package. Sharing fixtures across packages would couple
  owners for ~6 lines; `board.test.ts` reuses its own `freshSession` overrides instead.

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

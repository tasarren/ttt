---
title: Glossary of project IDs
description: Reference lookup for DEC, REQ, ACC, FND, and TASK identifiers cited across source code, tests, and contributor docs.
---

# Glossary of project IDs

Use this reference to look up IDs cited in source, tests, and contributor docs. Decisions explain why a rule exists. Requirements describe expected behavior. Acceptance cases describe what a check proves. Findings summarize evidence and its limits. Tasks summarize delivered work.

## Decisions (DEC)

### DEC-58 — Disambiguate teammate names with suffixes

When a new pane teammate needs a name already in use in that session, allocate an available suffix, such as `Mike-1`. Keep each teammate's stable ID and mailbox separate.
Readable names can share a base without transferring ownership of mail.

Main file: `packages/board/src/operations/identities.ts`.

### DEC-111 — Limit message bodies to 1 MiB

Reject bodies above 1,048,576 UTF-8 bytes. The CLI checks before it writes a recovery envelope. The daemon checks the decoded body again, so other clients cannot bypass the limit. The limit bounds the work required for one message.

Main files: `packages/cli/src/args.ts`, `packages/board/src/operations/boundary.ts`.

### DEC-114 — Report missing message files during offline import

Import legacy JSON while TTT is offline. If a receipt refers to a missing message file, omit the orphan and report it. Keep the rest of the usable history. This lets a legacy store with missing files migrate without silently losing receipts.

Main file: `packages/migrations/src/legacy/scan.ts`.

### DEC-115 — Import JSON without changing the source

The offline importer reads `TTT_HOME/boards` and writes `TTT_HOME/ttt.sqlite`. It needs no daemon and does not change legacy files unless the user separately consents to cleanup. Retaining those files lets an eligible `--force` run rebuild after an interruption.

Main files: `packages/cli/src/commands/migrate.ts`, `packages/migrations/src/legacy/scan.ts`.

### DEC-117 — Make legacy backup and cleanup optional

After successful import, remove legacy files only with `--cleanup` or interactive confirmation. `--cleanup` supplies consent even without a terminal. `--backup` requests a ZIP of the sources. If the requested backup fails, do not delete the sources.
An import must not destroy the only copy of the input.

Main files: `packages/cli/src/commands/migrate.ts`, `packages/migrations/src/legacy/cleanup.ts`.

### DEC-120 — Preserve distinct identities during legacy import

Capitalize each imported session and teammate name and use numeric suffixes for case collisions. Reserve existing normalized names before choosing a suffix. Use earliest recorded activity, then exact spelling for ties, to make the mapping repeatable. Report changed names and never merge histories or receipts.
Two case variants can have different delivery states or ACK notes on the same message.

Main file: `packages/migrations/src/legacy/plan.ts`.

### DEC-127 — Prefer compact Vitest scenarios

Use Vitest for automated tests. Prefer a shared scenario over separate checks that prove the same behavior. Test density is a local report where `agent-loader` is available, not a failing check.
Keep evidence for distinct behavior without carrying duplicate test code or one-off verification scripts.

Main files: `package.json`, `vitest.config.ts`.

### DEC-132 — Rename only the calling teammate

`ttt teammate rename NEWNAME` changes only the caller's name. The ID, mailbox, history, and bindings stay the same. A verified live pane's stamp follows the name. Rename its window only if the window carries the old name.
Renaming a teammate is different from renaming an arbitrary tmux window.

Main files: `packages/cli/src/commands/teammate.ts`, `packages/board/src/operations/identities.ts`.

### DEC-133 — Reserve one previous name per teammate

The last name stays reserved in the same session. Addressing it returns `RENAMED` without sending. The teammate can reclaim its own previous name. A subsequent rename releases the older name.
Readers get useful guidance without an unbounded alias history. Mail still follows the ID.

Main files: `packages/board/src/operations/identities.ts`, `packages/board/src/schema.ts`.

### DEC-144 — Resolve the caller by chat ID first

If a harness chat ID is present, resolve that chat's teammate without calling tmux. An unjoined chat must join and cannot borrow the pane's identity. Without a chat ID, a registered tmux pane can supply the caller.
Chats can share a pane or daemon without sharing a mailbox, and joined chats work without tmux.

Main files: `packages/daemon/src/context.ts`, `packages/cli/src/commands/hook.ts`.

### DEC-146 — Join each chat explicitly

`ttt join [SESSION] [--name NAME] [--replace]` binds the chat, not its pane. Inside tmux the session can come from tmux. Outside tmux supply the session for a new join. A different chat must use `--replace` to take over an occupied chat binding. Standalone shells get `TTT_CHAT`; registered pane shells keep their pane identity. A prompt hook says nothing to an unjoined chat (owner, 2026-12-17: an agent outside ttt sees no ttt text). There is no `--as`.
Explicit joins prevent an agent from taking a pane's or another chat's mailbox by accident.

Main files: `packages/cli/src/commands/join.ts`, `packages/cli/src/commands/hook.ts`, `packages/board/src/operations/identities.ts`.

### DEC-156 — Warn the sender and let urgent Codex mail steer

Show each unread, unwoken receipt to its sender once in the prompt notice or `ttt read --count` after the configured delay. Do not write a warning message to the board. For urgent Codex mail, try shared app-server `turn/start` and fall back to queueing if it fails.
The sender needs feedback when the recipient was not reached. Urgent delivery can degrade to queueing without losing the mail.

Main files: `packages/board/src/operations/warnings.ts`, `packages/daemon/src/wake.ts`.

### DEC-170 — Give runtime configuration one owner

The daemon reads and validates `config.jsonc`, or `config.json` if the first is absent, and uses that snapshot until restart. The CLI does not load the runtime file or derive a revision from disk. Legacy settings files do not affect runtime. An invalid restart leaves the running daemon in place.
An edit must not change behavior or break clients before the daemon adopts a valid snapshot.

Main files: `packages/daemon/src/settings.ts`, `packages/daemon/src/guardian.ts`, `packages/cli/src/commands/config.ts`.

### DEC-171 — Report current unread mail, not stale notices

Hooks check current eligibility for the exact binding and do not announce mail already read. The daemon rechecks claimed mail before sending, drops ineligible work, and releases work covered by live waits without penalizing retries. If eligible mail remains, rebuild the notice from that mail.
A delayed wake is not evidence of unread mail. A notice already accepted or stored by a harness may still outlive the last check.

Main files: `packages/board/src/operations/notices.ts`, `packages/cli/src/commands/hook.ts`, `packages/daemon/src/delivery.ts`.

### DEC-172 — Configure batch delay and cooldown separately (superseded)

Superseded by turn-end delivery: reply-needed mail wakes 10 s after the recipient's newest pending message, at most 60 s
after the first; urgent mail wakes at once; FYI mail never wakes by itself. The four `notify*` keys are accepted and ignored.
A chat wake carries the mail in full and marks it read.

Main files: `packages/board/src/operations/notices.ts`, `packages/daemon/src/settings.ts`, `packages/daemon/src/delivery.ts`.

## Requirements (REQ)

### REQ-28 — Bounded prompt notices

`ttt hook HARNESS` resolves the caller and prints one bounded summary of current eligible unread mail, or a join reminder if applicable. It never registers a teammate or changes receipt state. Exit 0 even on failure so the prompt can continue.

### REQ-32 — One binding of each kind per teammate

A teammate can hold one active pane binding and one active chat binding. Another chat must use `ttt join --replace` to take the chat binding. The displaced chat gets no notices for that binding.

### REQ-34 — Route native wakes before pane pastes

The daemon tries the active chat's wake route first. If it accepts, do not paste into that teammate's pane. A pane-only teammate continues to get tmux notices.

### REQ-35 — Queue normal notices and steer when supported

On queue-capable routes, normal input starts a turn when idle and waits for the current turn to end when busy. For urgent mail, request steering where supported and use the route's fallback when it is unavailable. Route acceptance alone does not establish a model turn.

### REQ-37 — Save route addresses, not credentials

At join, store the address the daemon needs to reach the chat. Never store route passwords or tokens in the board. Read the OpenCode credential from its private registration file for each attempt.

### REQ-38 — Keep mail unread when wake fails

If a wake route refuses or is unavailable, keep mail unread for the next prompt hook. Fall back to an eligible pane when available. Suppress repeated identical route failures for that binding until a wake accepts again.

### REQ-39 — Warn once about unread mail without an accepted wake

After `wake.warnSeconds` (default 300), the sender's prompt hook or `ttt read --count` can show a warning for a still-unread receipt without an accepted wake or pane paste. Show it once per message and recipient. Do not create a message row.

### REQ-40 — Allow native wake to be disabled

`wake.enabled` defaults to `true`. Setting it to `false` disables native wake and its sender warnings, not prompt hooks or tmux pane delivery.

### REQ-41 — Install and remove the Claude wake hooks

`ttt setup claude` adds a `SessionStart` hook that watches the chat's trigger path and a `FileChanged` hook with `asyncRewake`. `--remove` removes the TTT hooks without changing unrelated entries.

### REQ-46 — Hint at a related open thread without changing send behavior

After a new successful normal send, print at most one best-effort hint on stderr for the newest eligible open thread with unread mail to an overlapping recipient. Do not hint for replies, urgent or replacement sends, or replay. Leave admission, receipts, stdout, and retained results unchanged.

## Acceptance cases (ACC)

### ACC-11 — Initialize and reopen the SQLite store

Check atomic schema initialization, query-only readers, committed write counts, and unchanged stores after incompatible or invalid writes. Test: `packages/board/tests/store.test.ts`.

### ACC-12 — Keep stable identity and thread ownership

Check case-insensitive name allocation and separate session identities. Cross-session replies must preserve creator-session thread ownership after reopening the store. Name allocation test: `packages/cli/tests/identity.test.ts`.

### ACC-13 — Commit mail effects and replay results together

Check that rejected sends leave no effects, retries retain the original audience, and cancel or replacement changes only eligible receipts. Tests: `packages/cli/tests/identity.test.ts`, `packages/cli/tests/e2e.test.ts`.

### ACC-21 — Register a verified pane once

Concurrent first calls from one pane converge on one identity. Verified target discovery is reused, known offline targets keep queued mail, and a rejected operation creates no identities or messages. Test: `packages/cli/tests/identity.test.ts`.

### ACC-22 — Preserve identity across verified tmux changes

Check continuity through renames and verified reconnection, distinguish recreated objects, and refuse uncertain takeover. Check recovery when the DB commit succeeds but pane stamping fails. Tests: `packages/tmux/tests/tmux.test.ts`, `packages/cli/tests/identity.test.ts`.

### ACC-23 — Paste only to the verified pane

Check the target against its exact binding. GUI seats get no paste, dead or uncertain targets do not count as delivered, and delivery does not consume mail. Tests: `packages/cli/tests/delivery.test.ts`, `packages/cli/tests/e2e.test.ts`.

### ACC-24 — Scope waits to their live claimant

Check matching before result limits, one live claimant, release on disconnect, and recovery of an already committed read without resending or reporting an uncertain read as an empty timeout. Tests: `packages/cli/tests/recovery.test.ts`, `packages/cli/tests/e2e.test.ts`.

### ACC-25 — Freeze wait policy at admission

Check the idle ramp and cap, explicit-timeout bypass, stale streak handling, and once-only timeout accounting. Mutual-wait refusal uses live coverage of the original audience. Tests: `packages/board/tests/waits.test.ts`, `packages/cli/tests/recovery.test.ts`.

### ACC-26 — Suppress only notices a live wait covers

The same unread mail remains eligible for a notice after the covering wait disconnects. Observation neither consumes receipts nor marks them delivered once. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-27 — Bound active delivery and retry failures

Check due-time preservation, the normal quiet cap, urgent bypass, cancellation of hung attempts, and retry after a lost seat or worker stop. Only accepted references complete. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-28 — Preserve usable legacy history

Check source bytes, message and receipt fields, deterministic name mappings, orphan reports, and refusal of unsupported input. Tests: `packages/migrations/tests/import.test.ts`, `packages/cli/tests/migrate.test.ts`.

### ACC-29 — Recover interrupted import without overwriting newer work

Check atomic import, refusal to repeat a completed import without `--force`, and refusal to rebuild after newer writes. Tests: `packages/migrations/tests/import.test.ts`, `packages/cli/tests/migrate.test.ts`.

### ACC-30 — Verify legacy backup and consented cleanup

Check that a verified ZIP contains the original bytes and that corruption or changed sources prevent deletion. Cleanup requires consent, and import must preserve an existing destination config. Backup and cleanup tests: `packages/migrations/tests/import.test.ts`, `packages/cli/tests/migrate.test.ts`.

### ACC-31 — Restore a verified snapshot under exclusive ownership

Check WAL-backed snapshots, manifest mismatch refusal, interrupted restore, preservation of pending files, and rejection of requests from the old store incarnation. Tests: `packages/migrations/tests/restore.test.ts`, `packages/cli/tests/restore.test.ts`.

### ACC-35 — Exercise storage under bounded load

Check indexed mailbox access, bounds, WAL progress after reader release, exact replay, and retained history with growing history, unread backlogs, and concurrent writers. Test: `packages/cli/tests/load.test.ts` (`pnpm run check:load`).

### ACC-40 — Upgrade an existing store without losing rows

Check that startup applies the store migration once and keeps message bytes and row counts. Where the source identifies a root sender, keep that association. Test: `packages/cli/tests/upgrade.test.ts`.

### ACC-41 — Bind an unbound pane on the first `whoami`

Two calls produce one pane binding without creating messages, cancellations, or receipts. Test: `packages/cli/tests/identity.test.ts`.

### ACC-42 — List threads without consuming receipts

Check filters, stable ordering, paging, JSON output, and a marked fallback for untitled roots. Test: `packages/cli/tests/commands.test.ts`.

### ACC-43 — Enforce thread closure and reopen atomically

Only a participant can close the thread. Ordinary replies to closed threads fail without changes. `--reopen` reopens and replies in one commit. Test: `packages/cli/tests/commands.test.ts`.

### ACC-44 — Serialize concurrent close and reply

Check that each close/reply race produces one valid ordering and retries replay the committed outcome without duplicate effects. Test: `packages/cli/tests/commands.test.ts`.

### ACC-45 — Keep mail and identity across self-rename

Check that mail follows the teammate ID, a former name is reserved for its owner, and a later rename frees the older name. Check the tmux name update. Test: `packages/cli/tests/identity.test.ts`.

### ACC-47 — Register created panes immediately

A pane created as a teammate can receive mail before it runs `ttt`. A pane created with `--standalone` gets no binding or stamp. Test: `packages/cli/tests/identity.test.ts`.

### ACC-48 — Join and replace a chat without replacing its pane

A repeat join reuses the binding. Another chat gets `IDENTITY_CONFLICT` unless it uses `--replace`. Replacement keeps mail and leaves an existing pane binding intact. Test: `packages/cli/tests/identity.test.ts`.

### ACC-49 — Show a prompt notice only for the resolved caller

An eligible recipient gets one notice, a joined chat with no mail gets none, and an unjoined chat gets a join reminder even in a registered pane. Receipt state stays unchanged. Test: `packages/cli/tests/hook.test.ts`.

### ACC-50 — Bound hook output and failure handling

Check bounded autostart, an 8,000-byte notice limit, silent handling of malformed or empty input, and exit 0 with at most one diagnostic on daemon failure. Test: `packages/cli/tests/hook.test.ts`.

### ACC-51 — Keep chat identity independent of the pane

Joined chats use their own identity inside and outside tmux. Unjoined chats cannot read through a pane binding and get join guidance. Tests: `packages/cli/tests/identity.test.ts`, `packages/cli/tests/e2e.test.ts`.

### ACC-52 — Edit only TTT hook and plugin entries

Check user and project setup, idempotent repeats, byte-exact removal that preserves unrelated settings, and refusal to rewrite invalid config. Test: `packages/cli/tests/setup.test.ts`.

### ACC-61 — Store wake routes safely at join

Check route addresses without secrets. Upgrade keeps existing rows with empty routes, and a repeat join fills the route. Tests: `packages/cli/tests/identity.test.ts`, `packages/cli/tests/upgrade.test.ts`.

### ACC-62 — Prefer OpenCode native wake and fall back to paste

The fixture sees queue for normal mail and steer for urgent mail, with no subject or body. Accepted wakes do not paste. Refusal logs a diagnostic and can fall back to the bound pane without reading mail. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-63 — Queue Codex mail through the stored route

The fixture checks the thread, working directory, and `CODEX_HOME`. A missing socket makes no call. A failed queue reports refusal and leaves mail unread. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-64 — Fire only the matching Claude hook with unread mail

Check repeatable installation and removal. The chat's own trigger with eligible mail emits a notice and exits 2. Another chat's trigger or no mail exits 0 without a wake. Tests: `packages/cli/tests/setup.test.ts`, `packages/cli/tests/hook.test.ts`.

### ACC-65 — Warn the sender once without creating mail

Check that a route refusal or unconfirmed Claude wake leads to a once-only sender warning after the configured delay and that the receipts stay unread. Test: `packages/cli/tests/hook.test.ts`.

### ACC-66 — Disable native wake without disabling paste

With `wake.enabled: false`, the fixture sees no route call and the pane can still receive a notice. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-68 — Distinguish urgent steering from queued normal delivery

The harness check compares urgent input during an OpenCode or Codex turn with normal input after it. Claude records busy behavior without a steering claim. The Codex socket fixture checks acceptance and queue fallback. Fixture test: `packages/cli/tests/delivery.test.ts`.

### ACC-70 — Confirm and clean up Claude wake triggers

Only the matching `.fired` record confirms delivery. Replacing the chat removes its old trigger and fire record, and setup removal deletes the wake directory. Tests: `packages/cli/tests/hook.test.ts`, `packages/cli/tests/identity.test.ts`, `packages/cli/tests/setup.test.ts`.

### ACC-71 — Apply runtime settings only at a valid restart

Check that disk edits leave active settings unchanged, invalid restart preserves the current daemon, and valid restart adopts the validated snapshot. Keep exact committed replay and fence incompatible pending requests. Test: `packages/cli/tests/daemon.test.ts`.

### ACC-72 — Recheck delivery against current mail

Check that reads, cancellations, expiry, and wait cover affect notices correctly, including after a tmux quiet wait. Tests: `packages/cli/tests/delivery.test.ts`, `packages/cli/tests/hook.test.ts`.

### ACC-73 — Pace normal notices per recipient ID (superseded)

Superseded with DEC-172: check that FYI mail alone never wakes, rides along with a reply-needed wake, a burst wakes once after the quiet window, urgent wakes at once, and old keys still start. Test: `packages/cli/tests/delivery.test.ts`.

### ACC-74 — Hint only after an eligible fresh send

Check the newest eligible overlapping thread, including group sends. Unrelated or replayed sends and unbound callers get no hint. A hint lookup failure does not block the send. Tests: `packages/cli/tests/commands.test.ts`, `packages/cli/tests/e2e.test.ts`.

### ACC-80 — Optional tmux module isolation

Verifies that when `tmux.enabled` is `false` or tmux is unavailable, `@ttt/tmux` never spawns tmux, and when enabled outside a tmux session it skips pane operations without breaking mail. Tests: `packages/tmux/tests/module.test.ts`.

### ACC-81 — Unix and remote WebSocket Bearer auth and live subscribe

Verifies that the daemon serves the same JSON framing over Unix sockets and optional remote WebSocket with constant-time Bearer auth (upgrade header and first-frame `op: "auth"`) and streams live `DaemonEvent` envelopes over `subscribe`. Tests: `packages/daemon/tests/transport.test.ts`.

## Findings (FND)

### FND-127 — Budget the whole prompt hook run

Isolated latency measurements informed the hook deadline, including startup costs. The current CLI caps a whole prompt-hook run, including daemon autostart, at 15 seconds. The installed command hook allows 20 seconds. Earlier measurements were not a worst-case bound.

### FND-133 — Tie notice suppression to the live wait socket

Socket tests showed that a durable wait row is not enough to suppress a notice. Suppression uses a live claim and its scope. The notice lookup samples live claims at dispatch, so a disconnect can suppress one lookup before the next scan.

### FND-149 — Preserve receipts through import name collisions

A legacy import fixture kept all 19 valid receipts with distinct state and notes, including case-colliding names. Deterministic capitalization and suffixes preserve identities. The same small fixture informed the ZIP size limits, not a general capacity guarantee.

### FND-150 — Persist due times and complete only accepted deliveries

A synthetic delivery fixture showed that original due times survive suppression and retry, and that completion must match the current claim, binding, and accepted receipts. The writer owns this work. The fixture did not establish timing guarantees for real routes.

## Tasks (TASK)

### TASK-18 — Verify exact tmux identity evidence

Defined and checked a server, session, and pane descriptor that distinguishes live continuity from reused names or sockets.

### TASK-19 — Couple verified registration and durable routing

Made concurrent calls from one verified pane converge and committed first-use registration with the operation that needs it.

### TASK-28 — Back up and restore application stores

Added verified snapshots and exclusive restore, preserving pending files while assigning a new store incarnation before intake.

### TASK-30 — Move retained commands to the daemon-backed store

Moved message commands to daemon execution and queries, kept recovery envelopes, and retired unused runtime JSON paths while retaining offline legacy import.

### TASK-34 — Measure store growth and backlog

Added the real-schema workload that measures query plans, latency, memory, and WAL progress while checking history and replay.

### TASK-49 — Make chat IDs decide the caller

Made joined chats send, read, and get hook notices without tmux, and refused unjoined chats instead of borrowing the pane identity.

### TASK-50 — Update the pane after a self-rename

Made a self-rename from a joined chat update its verified live pane's stamp and any window carrying its old name.

### TASK-61 — Steer urgent Codex mail

Added shared Codex app-server `turn/start` for urgent notices, with `codex queue` as the fallback when the call fails.

### TASK-90 — Tmux subscribers, quiet verb, and binding provider

Consolidated `@ttt/tmux` into a unified `BindingProvider`, `TmuxCliSubscribers`, `ttt tmux quiet`, `ttt tmux create-session`, and `LayoutCodec`.

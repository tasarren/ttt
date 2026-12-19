# ttt workspace contract

`ttt` is durable, batched messaging between agent chats and tmux panes. Read `docs/contributing/index.md`
before changing a package.

## Ownership

- Ten packages form an acyclic graph; nothing imports upward. `@ttt/events` has no internal deps;
  `@ttt/core` holds pure shared types, errors, vocabularies, event maps, and module contracts (zero `commander`
  and zero `zod` in its root barrel); `@ttt/cli-kit` holds Commander helpers and `CommandDef`/`CommandScope`/`CliModule`;
  `@ttt/engine` owns the SQLite store, schema, `migrations/`, backup/restore, and JSON import; `@ttt/board` owns
  mailbox operations; `@ttt/daemon-client` owns transports; `@ttt/daemon` is server only; `@ttt/harnesses` and
  `@ttt/tmux` are modules; `@ttt/cli` is the composition root and the only bin. `docs/architecture/index.md` lists
  each package's dependencies.
- Modules meet only through `@ttt/core` contracts (`TttModule`, `ModuleRegistry` with `bindingProviders`,
  `callerResolvers`, and `configParsers`), `@ttt/cli-kit` (`CliModule`, `CommandDef`), and the `EventBus`.
  `@ttt/daemon` never imports `@ttt/tmux` or `@ttt/harnesses`; modules never import the daemon, board, or CLI.
  Hooks that return a result or take an `AbortSignal` are capabilities, not events.
- `@ttt/tmux` is optional (`tmux.enabled`: `true`, `false`, `"auto"`). Code outside it must work with it absent.
  Static `configParsers` are registered at composition roots before checking `tmuxEnabled()`.
- Application `process.env` reads live only in `packages/daemon/src/config/env.ts`; application code
  receives typed options. Tests and verification scripts may set isolated child-process environments.
- One operation, one file. Split only on unrelated reasons to change; length is not a reason.
- No forwarding layers, no `utils`/`helpers` buckets, no interface with a single implementation. The
  substitution boundaries are the tmux command runner, the client transport and the module capability hooks.
- Cohesive classes own state and behavior; a package root composes them. Never wrap a class method in an exported
  function. Free `export function`s are only stateless pure utilities with real external callers.

## Standards

- Corepack/pnpm only; never npm, tsx, or Bun. CI selects its Node and pnpm versions.
- Reproduce CI with Docker. Keep alternate runtimes/tmux builds inside Docker; no host installs or configuration mounts.
- No script when pnpm, a tool or a test already does the job. Docker lab scripts live in `docker/scripts/`.
- Use root `tmp/` (ignored) for scratch files, audit logs, downloads, and disposable checkouts, not
  `/tmp`. Do not commit temporary artifacts.
- Strict, erasable ESM TypeScript with `.ts` import specifiers. Lint and tsconfig are copied from the
  `@uft-ai` harness workspace; do not loosen them.
- Repeated domain values are `as const` vocabularies beside their types (`MessageKind`, `ReceiptState`).
- Validate every boundary (wire frames, stored results, config, files) with `zod`; build CLI command trees with
  `commander`. Application SQL uses Drizzle typed query builders; raw `sql` only for SQLite primitives Drizzle
  lacks (pragmas, blob slices, expression ordering).
- Readable code: descriptive names (no single-letter variables), no nested ternaries, lines well under 160
  characters.
- Tests use vitest, strict assertions, real files and, for tmux, a real private tmux server. No skipped tests.
  Test code stays at or below 20% of package code (`pnpm run check:code:density`). Tests are minimal: e2e,
  real validation, workflow scenarios; no unit test that a scenario already proves.
- Deliberate shortcuts carry a `// ponytail:` comment naming the ceiling.
- Cite a plan ID (`DEC-`, `REQ-`, `ACC-`, `FND-`, `TASK-`) in code only with its entry in `docs/contributing/glossary.md`.

## Before closing a change

`pnpm run check` must pass: version sync, typecheck, lint, tests (including the tmux e2e), build, and UI stories.
Update `README.md` when behavior or settings change, in the same change.
Record user-facing changes in `CHANGELOG.md` under `Unreleased`; move them to a dated version section
when preparing that release. Do not describe planned fixes as completed changes.

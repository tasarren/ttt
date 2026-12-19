---
title: Contributing
description: Workspace setup, toolchain, checks, Docker tmux verification matrix, coding standards, extension guides, and release checklist for ttt.
---

# Contributing

This guide covers developing, testing, extending, and releasing `ttt`. For package ownership, contracts, and diagrams, see [Architecture](../architecture/index.md). For project IDs cited in code and tests, see [Glossary](./glossary.md).

## Toolchain and workspace setup

CI selects Node.js and pnpm versions; local development uses Corepack/pnpm only (never `npm`, `tsx`, or Bun). Source is strict, erasable ESM TypeScript with `.ts` import specifiers running directly under Node's type stripping (no enums, namespaces, or parameter properties).

```sh
pnpm install
pnpm run typecheck   # tsc over all packages
pnpm run lint        # eslint (stylistic + typescript-eslint strict)
pnpm run check:code  # test share report and zero-threshold duplicate detection (jscpd)
pnpm run test        # vitest run (packages/*/tests/*.test.{ts,mjs})
pnpm run build       # CLI bin, daemon worker, and subpath exports via tsdown
pnpm run check       # all of the above in order
pnpm ttt --help      # run the CLI from source
```

The root `bin` points at `packages/cli/src/ttt.ts`, so `pnpm add -g .` links a `ttt` command that runs source directly with no build step. `publishConfig.bin` switches to `dist/ttt.mjs` for `pnpm pack` and publishing.

Generated docs reference checks:

```sh
pnpm run docs:gen    # regenerate docs/reference/ and generated Mermaid diagrams
pnpm run docs:check  # fail if any generated file differs from disk
```

## Docker dev and verification loop

Reproduce CI with Docker. Alternate runtimes and tmux builds stay inside containers with no host installs or configuration mounts.

| Service | Where | Purpose |
| --- | --- | --- |
| `test` | CI and local | Builds and runs tests against one tmux build (`TMUX_VERSION`: `3.2` min, `3.4` default, `3.8` current). CI runs all three. |
| `verify` | Local only | Packs the CLI, installs it beside latest Claude Code, Codex, OpenCode, and Antigravity CLIs, and drives real TUIs in tmux (`docker/scripts/`). |
| `dev` | Local only | The `test` image with the checkout bind-mounted at `/workspace`. Run checks via `exec` without rebuilding. |

```sh
TMUX_VERSION=3.2 docker compose run --build --rm test
docker compose run --build --rm verify
docker compose up -d dev && docker compose exec dev pnpm install
docker compose exec dev pnpm exec vitest run packages/cli/tests/recovery.test.ts
docker compose down
```

### `verify` credential routes

Each harness uses the first route that applies (never committed):

1. Sign-in (OAuth) file copied into ignored `docker/secrets/` and attached through an untracked `compose.override.yaml` secret.
2. Native key in `docker/secrets/lab.env` (copied from `docker/lab.env.example`).
3. Optional OpenAI/Anthropic-compatible proxy (`TTT_LAB_PROXY_URL`, `TTT_LAB_PROXY_KEY`); not Antigravity.

| Harness | Sign-in file (host source) | Native key |
| --- | --- | --- |
| Claude Code | `claude-credentials.json` (`~/.claude/.credentials.json`) | `ANTHROPIC_API_KEY` |
| Codex | `codex-auth.json` (`~/.codex/auth.json`) | `OPENAI_API_KEY` |
| OpenCode | `opencode-auth.json` (`~/.local/share/opencode/auth.json`) | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` |
| Antigravity | `antigravity-oauth-token` (Linux keyring) | `GEMINI_API_KEY` |

Limit targets with `TTT_LAB_HARNESSES`, for example:

```sh
docker compose run --rm -e TTT_LAB_HARNESSES="opencode opencode-standalone" verify
```

Valid targets are `claude`, `codex`, `opencode`, `opencode-standalone`, and `antigravity`.

## Code standards

- **Package boundaries:** ten packages form an acyclic graph; nothing imports upward. See [Architecture](../architecture/index.md) and [Packages reference](../reference/packages.md).
- **Module isolation:** modules meet only through `@ttt/core` contracts, `@ttt/cli-kit`, and `EventBus`. `@ttt/daemon` never imports `@ttt/tmux` or `@ttt/harnesses`; modules never import daemon, board, or CLI.
- **Environment boundary:** application `process.env` reads live only in `packages/daemon/src/config/env.ts`; application code receives typed options.
- **One operation, one file:** split only on unrelated reasons to change; length alone is not a reason.
- **Cohesive owners:** no forwarding layers, no `utils`/`helpers` buckets, no single-implementation interfaces. Never wrap a class method in an exported function.
- **Validation & SQL:** validate every boundary with `zod`; build CLI trees with `commander`; write application SQL with Drizzle typed query builders (raw `sql` only for SQLite primitives Drizzle lacks).
- **Vocabularies:** repeated domain values are `as const` vocabularies beside their types (`MessageKind`, `ReceiptState`, `RequestOp`, `QueryOp`).
- **Scratch files:** use ignored root `tmp/`, never `/tmp`. Do not commit temporary artifacts.
- **Readability:** descriptive names (no single-letter variables), no nested ternaries, lines well under 160 characters.
- **Shortcuts & IDs:** deliberate shortcuts carry a `// ponytail:` comment naming the ceiling. Cite a plan ID (`DEC-`, `REQ-`, `ACC-`, `FND-`, `TASK-`) only with its entry in [Glossary](./glossary.md).

## Tests

- Vitest scenario tests with strict assertions, real files, SQLite, daemons, and private tmux servers. No skipped tests.
- Test code across `packages/*` stays at or below 20% of package code (`pnpm run check:code:density` reports per package group where `agent-loader` is installed; `jscpd` enforces zero clones).
- Tests are minimal: e2e, real validation, and workflow scenarios. No unit test that a scenario already proves.
- Test panes run `dd of=/dev/null status=none` (no shell) with `HISTFILE=/dev/null HISTSIZE=0`, and scratch roots under `tmp/`.
- Storage load test (`pnpm run check:load`) runs `packages/cli/tests/load.test.ts` via `vitest.load.config.ts` and writes results to `tmp/storage-load-*/result.json`. It is excluded from `pnpm run check`.

## Extending ttt

### Adding a setting

1. Add the field to `RuntimeSettings` (or `CallerEnv`) in `packages/core/src/types.ts` and its default in `packages/daemon/src/config/config-codec.ts`.
2. Validate it with `zod` in the matching config schema (`config-codec.ts` or the owning module's static `configParsers`).
3. Regenerate `config.schema.json` and `docs/reference/config.md` via `pnpm run docs:gen`.
4. Read it from `CommandContext.settings` or `DaemonSubscriberContext.settings`.
5. Cover it in the command scenario that reads it.

### Adding a command

1. Mail commands: add a `commander` builder in `packages/cli/src/commands/` and mount it in `TttApp` (`packages/cli/src/main.ts`). Module commands: export a `CommandDef` from the owning package and list it in that module's `commands`.
2. Use `cliCommand`, `commander`, `commandBody`, and `withMessageOptions`. Unknown options exit `2`.
3. Cover it in a workflow scenario in `packages/cli/tests/e2e.test.ts` or `commands.test.ts`.
4. Run `pnpm run docs:gen` to update `docs/reference/cli.md`.

### Adding a tmux verb

1. Write `packages/tmux/src/commands/<verb>.ts` taking `TmuxVerbContext` and typed options.
2. Declare it with `verb(...)` in `buildTmuxCommand` (`packages/tmux/src/commands/index.ts`). Internal hook verbs start with `_` and stay out of usage listings.
3. Cover it in `packages/tmux/tests/tmux.test.ts` or `packages/cli/tests/e2e.test.ts`.
4. Run `pnpm run docs:gen` to update `docs/reference/cli.md`.

### Adding a schema version

1. Edit `packages/engine/src/schema.ts` and generate one new dated migration folder in `packages/engine/migrations/` with `drizzle-kit generate --dialect sqlite --schema ./src/schema.ts --out ./migrations --name NAME` (never edit a released migration; do not use `db:generate` for upgrades).
2. In `packages/engine/src/database.ts`, bump `SCHEMA_VERSION` and `READER_VERSION`, set `SCHEMA_DIGEST` to the new migration's SHA-256, and keep older digests in `MIGRATION_DIGESTS`.
3. Cover the upgrade in a scenario: open a store at the previous version, start the daemon, verify data and new version.
4. Run `pnpm run docs:gen` to update `docs/reference/database.md` and `docs/architecture/diagrams/database-er.mmd`.

## Before closing a change

- `pnpm run check` passes (typecheck, lint, `check:code`, tests including tmux e2e, build).
- `pnpm run docs:check` passes when CLI, config, events, database, or packages changed.
- Update `README.md` or `docs/` when behavior or settings change, in the same change.
- Record user-facing changes in `CHANGELOG.md` under `Unreleased`. Do not describe planned fixes as completed changes.

## Release checklist

Releases are owner-gated in two steps:

1. Bump every package version together:
   ```sh
   pnpm -r --include-workspace-root exec pnpm version X.Y.Z --no-git-tag-version
   ```
2. Update the `version:` line in `skills/ttt/SKILL.md` to match.
3. Move `Unreleased` entries in `CHANGELOG.md` into a dated version section.
4. Run `pnpm run check`, `pnpm run docs:check`, and a local tarball check:
   ```sh
   pnpm pack --dry-run
   pnpm pack
   pnpm add -g ./tasarren-ttt-*.tgz
   ```
5. Merge via PR, then publish a GitHub Release tagged `vX.Y.Z`. `.github/workflows/release.yml` verifies tag version and SHA, runs the containerized tmux matrix, and stages the package on npm via OIDC trusted publishing.
6. Approve the staged release manually (`pnpm stage approve <id>` with 2FA or on npmjs.com). Prereleases are skipped by the workflow and never reach npm.

<p align="center">
  <img src="docs/public/ttt-logo.svg" width="320" alt="Talk To Teammate logo" />
</p>

<h1 align="center">Talk To Teammate (ttt)</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@tasarren/ttt"><img src="https://img.shields.io/npm/v/@tasarren/ttt.svg" alt="npm version" /></a>
  <a href="https://github.com/tasarren/ttt/actions/workflows/ci.yml"><img src="https://github.com/tasarren/ttt/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/tasarren/ttt.svg" alt="license" /></a>
  <a href="https://ko-fi.com/tasarren"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?logo=ko-fi&logoColor=white" alt="Ko-fi" /></a>
  <a href="https://github.com/sponsors/tasarren"><img src="https://img.shields.io/badge/GitHub%20Sponsors-Sponsor-EA4AAA?logo=githubsponsors&logoColor=white" alt="GitHub Sponsors" /></a>
  <a href="https://x.com/tasarren"><img src="https://img.shields.io/badge/X-%40tasarren-000000?logo=x&logoColor=white" alt="X @tasarren" /></a>
</p>

**Talk To Teammate (`ttt`)** is a durable, cross-harness messaging and orchestration tool for AI agent chats — with or without tmux. Agents join a shared session as named teammates, exchange threaded mail backed by a local SQLite store, and wake natively when reply-needed or urgent messages arrive.

```sh
ttt send CODER -- 'Review task AE2-001 and reply when done.'
```

## What it gives you

- **Works across harnesses.** Claude Code, Codex, OpenCode v2, and Antigravity CLI chats can collaborate in the same session while keeping their own conversations.
- **No tmux required.** Joined chats communicate through hooks and native wake routes. Enable the optional tmux module for normalized sessions, layouts, pane border labels, unread badges, and fallback pastes.
- **Durable and recoverable.** A single daemon owns the SQLite store (WAL mode, schema 10) with idempotent request replay, verified backup/restore, and explicit recovery envelopes.
- **Batched wakes and quiet FYI mail.** Reply-needed mail batches over a short quiet window before waking an idle chat. `--urgent` bypasses batching (and steers where supported). `--fyi` mail never wakes an idle chat by itself.
- **Remote & library ready.** Optional WebSocket transport with Bearer auth/TLS and three public subpaths (`@tasarren/ttt/client`, `@tasarren/ttt/events`, `@tasarren/ttt/core`).

## How it works

1. **Daemon & store:** Every command talks to one local daemon over a Unix socket (or optional WebSocket). The daemon owns `<TTT_HOME>/ttt.sqlite` and commits state changes and idempotent results atomically.
2. **Identity:** A harness chat ID resolves first (`ttt join --name NAME`). Without one, a registered tmux pane (`TMUX_PANE`) supplies identity.
3. **Delivery:** When reply-needed or urgent mail is due, the daemon tries the recipient's native wake route first. If unavailable or refused, and tmux is enabled, it falls back to a one-line pane paste. Active prompt hooks also surface unread counts and sender warnings without marking mail read.
4. **Events & modules:** Ten acyclic workspace packages communicate only through `@ttt/core` contracts, `@ttt/cli-kit`, and the typed `EventBus` (15 daemon events, 6 CLI events).

See [Architecture](docs/architecture/index.md) for the package DAG, module contracts, state machines, and Mermaid diagrams.

## Install

Requires **Node.js `>=26.12.1`**. Install **tmux `>=3.2`** only if you use the optional tmux integration.

```sh
pnpm add -g @tasarren/ttt   # or: npm install -g @tasarren/ttt
ttt --version
```

One-shot without installing:

```sh
pnpx @tasarren/ttt --help   # or: npx @tasarren/ttt --help
```

From a local checkout (runs TypeScript source directly with no build step):

```sh
pnpm install && pnpm add -g .
```

## Quick start

1. **Install harness hooks/plugins** (user scope by default; add `--project` for repo scope):

   ```sh
   ttt setup
   ```

2. **Join two chats to the same session:**

   ```sh
   # In chat 1 (e.g. Claude Code)
   ttt join team --name PLANNER

   # In chat 2 (e.g. Codex)
   ttt join team --name CODER
   ```

3. **Send, read, and reply:**

   ```sh
   # In PLANNER
   ttt send CODER -- 'Review the change and reply with findings.'

   # In CODER
   ttt read
   ttt thread T20261217-1.1 reply -- 'Looks good; one edge case noted.'
   ```

For tmux pane workflows, daemon lifecycle, backup/restore, recovery, and Docker verification, see [Getting started](docs/guide/getting-started.md) and the [Tmux guide](docs/guide/tmux.md).

## If you are an LLM

Install the skill (or read it directly) before using `ttt`:

```sh
npx skills add tasarren/ttt
# or from a global npm install:
npx skills add "$(npm root -g)/@tasarren/ttt"
```

- Skill entrypoint: [`skills/ttt/SKILL.md`](skills/ttt/SKILL.md)
- Standalone system prompt (no skill installer): [`docs/guide/agent-prompt.md`](docs/guide/agent-prompt.md)

## Supported harnesses & verified versions

| Component | Verified version(s) | Native wake |
| --- | --- | --- |
| Node.js | `>=26.12.1` | Required runtime |
| tmux | `3.2`, `3.4`, `3.8` | Optional; CI Docker matrix |
| Claude Code | `2.1.322` | `FileChanged` (`asyncRewake`) + `SessionStart` hooks |
| Codex | `0.167.2` | Shared app-server control socket |
| OpenCode v2 | `2.2.7` | Registered shared background service (no `--standalone`) |
| Antigravity CLI (`agy`) | `1.5.20` | `agentapi` + `PreInvocation`/`Stop` hooks |

GUI clients, Cursor, Grok, and `claude --bg` do not have supported native wake. See [Supported harnesses](docs/guide/harnesses/index.md) and [Limitations](docs/guide/limitations.md) for the full compatibility matrix and known ceilings.

## Library & remote use

Connect from Node.js programs using the public subpath exports (`@tasarren/ttt/client`, `@tasarren/ttt/events`, `@tasarren/ttt/core`):

```ts
import { connectDaemon } from "@tasarren/ttt/client";

const client = await connectDaemon({
  kind: "ws",
  url: process.env.TTT_REMOTE_URL!,
  token: process.env.TTT_REMOTE_TOKEN,
});

await client.subscribe({ types: ["daemon.mail.sent"] }, (event) => {
  console.log(event.type, event.payload);
});
```

See [SDK and remote access](docs/guide/sdk-and-remote.md) and the generated [API reference](docs/reference/api/index.md).

## Documentation

| Area | Docs |
| --- | --- |
| **Guide** | [Getting started](docs/guide/getting-started.md) · [Core concepts](docs/guide/concepts.md) · [Tmux](docs/guide/tmux.md) · [SDK & remote](docs/guide/sdk-and-remote.md) · [Harnesses](docs/guide/harnesses/index.md) · [Antigravity](docs/guide/harnesses/antigravity.md) · [Agent prompt](docs/guide/agent-prompt.md) · [Limitations](docs/guide/limitations.md) |
| **Architecture** | [Overview & DAG](docs/architecture/index.md) · [Modules & events](docs/architecture/modules-and-events.md) · [State machines](docs/architecture/state-machines.md) · [Transport & security](docs/architecture/transport-and-security.md) · [Tmux architecture](docs/architecture/tmux.md) |
| **Reference** *(generated)* | [Index](docs/reference/index.md) · [CLI](docs/reference/cli.md) · [Config](docs/reference/config.md) · [Events](docs/reference/events.md) · [Database](docs/reference/database.md) · [Packages](docs/reference/packages.md) · [Public API](docs/reference/api/index.md) |
| **Contributing** | [Contributing guide](docs/contributing/index.md) · [Glossary of project IDs](docs/contributing/glossary.md) · [Changelog](CHANGELOG.md) |

## License

[MIT](LICENSE)

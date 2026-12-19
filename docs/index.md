---
title: Talk To Teammate (ttt)
description: Documentation for Talk To Teammate (ttt), durable cross-harness messaging for AI agents with or without tmux.
---

<p align="center">
  <img src="./public/ttt-logo.svg" width="320" alt="Talk To Teammate logo" />
</p>

# Talk To Teammate (`ttt`)

Talk To Teammate (`ttt`) is a cross-harness orchestration and messaging tool for AI agents, with or without tmux. Agents join a shared session as named teammates, exchange durable mail in threads, and receive native wakes when new messages arrive.

## Sections

| Section | Contents |
| --- | --- |
| [Guide](./guide/getting-started.md) | Install, daemon lifecycle, quick start, core concepts, tmux setup, SDK and remote access, agent prompt, harnesses, and limitations. |
| [Architecture](./architecture/index.md) | Package DAG, module and event contracts, runtime state machines, transport and security, tmux architecture, and Mermaid diagrams. |
| [Reference](./reference/index.md) | Auto-generated CLI, configuration, EventBus, SQLite database, package graph, and public TypeScript API documentation. |
| [Contributing](./contributing/index.md) | Workspace setup, checks, Docker tmux matrix, coding standards, release process, and project ID glossary. |

## Quick links

- [Getting started](./guide/getting-started.md) — install `ttt`, manage the daemon, send your first message.
- [Core concepts](./guide/concepts.md) — sessions, identity, threads, native wake vs `--fyi`, waits, and warnings.
- [Supported harnesses](./guide/harnesses/index.md) — Claude Code, Codex, OpenCode v2, Antigravity CLI, and verified versions.
- [SDK and remote access](./guide/sdk-and-remote.md) — `@tasarren/ttt/{client,events,core}`, WebSocket transport, and TLS.
- [Tmux guide](./guide/tmux.md) — optional `agents` profile, layouts, and pane workflows.
- [Limitations](./guide/limitations.md) — harness matrix, runtime ceilings, and known gaps.
- [Agent prompt](./guide/agent-prompt.md) — standalone prompt rules for agents without the `ttt` skill.

---
title: Architecture Overview
description: Ten-package acyclic dependency graph, ownership boundaries, and core design principles of ttt.
---

# Architecture Overview

`ttt` is organized as ten workspace packages that form a strict acyclic dependency graph. Nothing imports upward, and optional modules plug into composition roots through shared contracts and typed events.

For the generated package dependency list and versions, see [Packages Reference](../reference/packages.md). The generated dependency graph source lives in [package-dag.mmd](./diagrams/package-dag.mmd).

## Ten-package DAG

```mermaid
flowchart TD
  events["@ttt/events (0 internal deps)"]
  core["@ttt/core (pure primitives and contracts)"]
  clikit["@ttt/cli-kit (Commander helpers and CommandDef)"]
  engine["@ttt/engine (SQLite, Drizzle, migrations, backup)"]
  board["@ttt/board (mailbox and repositories)"]
  client["@ttt/daemon-client (Unix and WebSocket SDK)"]
  daemon["@ttt/daemon (server, dispatcher, scheduler, WS)"]
  harnesses["@ttt/harnesses (claude, codex, opencode, antigravity)"]
  tmux["@ttt/tmux (optional adapter, verbs, subscribers)"]
  cli["@ttt/cli (composition root and bin)"]

  core --> events
  clikit --> core
  engine --> core
  engine --> events
  engine --> clikit
  board --> core
  board --> events
  board --> engine
  client --> core
  client --> events
  daemon --> core
  daemon --> events
  daemon --> engine
  daemon --> board
  daemon --> clikit
  harnesses --> core
  harnesses --> events
  harnesses --> clikit
  tmux --> core
  tmux --> events
  tmux --> clikit
  cli --> core
  cli --> events
  cli --> clikit
  cli --> engine
  cli --> board
  cli --> client
  cli --> daemon
  cli --> harnesses
  cli --> tmux
```

## Package responsibilities

| Package | Responsibility | Internal dependencies |
| --- | --- | --- |
| `@ttt/events` | Typed in-process `EventBus` and JSON event envelopes. | None |
| `@ttt/core` | Pure errors, constants, `as const` vocabularies, DTOs, event maps, and module contracts (`TttModule`, `ModuleRegistry`). Zero `commander` and zero `zod` in the root barrel. | `@ttt/events` |
| `@ttt/cli-kit` | Commander helpers, `CommandDef`, `CommandScope`, and `CliModule` contracts. | `@ttt/core` |
| `@ttt/engine` | SQLite/Drizzle store, schema, generated `migrations/`, backup/restore, and legacy JSON import (`fflate`). | `@ttt/core`, `@ttt/events`, `@ttt/cli-kit` |
| `@ttt/board` | Mailbox scheduler, idempotency, result retention, and transaction-scoped repositories. | `@ttt/core`, `@ttt/events`, `@ttt/engine` |
| `@ttt/daemon-client` | Framing, Unix socket and WebSocket transports, request recovery envelopes, and high-level `DaemonClient`. | `@ttt/core`, `@ttt/events` |
| `@ttt/daemon` | Home ownership lock, guardian supervisor, fair dispatcher, SQLite worker, delivery scheduler, closed-seat sweep, and optional WebSocket listener. | `@ttt/core`, `@ttt/events`, `@ttt/engine`, `@ttt/board`, `@ttt/cli-kit` |
| `@ttt/harnesses` | Native harness folders (`claude`, `codex`, `opencode`, `antigravity`) owning wake, route discovery, titles, presets, `setup`, and `hook`. | `@ttt/core`, `@ttt/events`, `@ttt/cli-kit` |
| `@ttt/tmux` | Optional tmux adapter, semantic pane/window verbs, layouts, CLI subscribers, and binding provider. | `@ttt/core`, `@ttt/events`, `@ttt/cli-kit` |
| `@ttt/cli` | Sole composition root (`TttApp` and `daemon-entry.ts`) and published `ttt` binary. | All packages |

## Core design principles

1. **Strict ownership boundaries.** `@ttt/daemon` never imports `@ttt/tmux` or `@ttt/harnesses`. Modules never import `@ttt/daemon`, `@ttt/board`, or `@ttt/cli`.
2. **Domain-pure events.** Event names and payloads in `@ttt/core` do not expose `paneId`, `windowName`, `tmux`, harness names, tokens, or private routes. Commands emit what happened in the domain.
3. **Module-owned environment.** Application `process.env` reads live only in `packages/daemon/src/config/env.ts` (`callerEnv`). `@ttt/tmux` reads `$TMUX_PANE` inside its own subscribers and capabilities; `@ttt/harnesses` owns harness-specific wake and route files.
4. **Natural bundle isolation.** Extracting Commander helpers into `@ttt/cli-kit` and keeping Zod schemas out of `@ttt/core`'s runtime root barrel keeps the client SDK free of `commander`, `zod`, `node:sqlite`, and `drizzle-orm`.
5. **Cohesive classes over forwarding layers.** Each subsystem owns its state and behavior. Free exported functions exist only for stateless pure utilities with external callers.

## Read next

- [Modules and Events](./modules-and-events.md) — `ModuleRegistry`, `EventBus`, and end-to-end event flows.
- [State Machines](./state-machines.md) — teammate, receipt/delivery, thread, wait, and daemon lifecycles.
- [Transport and Security](./transport-and-security.md) — Unix sockets, remote WebSocket, Bearer auth, and config boundaries.
- [tmux Architecture](./tmux.md) — semantic tmux adapter, user options, identity evidence, and profiles.
- [Database Reference](../reference/database.md) and [database-er.mmd](./diagrams/database-er.mmd) — generated Drizzle schema docs.

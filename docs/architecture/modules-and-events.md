---
title: Modules and Events
description: The four-contract ModuleRegistry, domain-pure EventBus catalogs, optional @ttt/tmux gating, and end-to-end flows.
---

# Modules and Events

Modules meet only through `@ttt/core` contracts (`TttModule`, `ModuleRegistry`), `@ttt/cli-kit` (`CliModule`, `CommandDef`), and the typed `EventBus`. Only `@ttt/cli` (`TttApp` and `daemon-entry.ts`) composes modules together.

For the generated field-by-field payload reference, see [Events Reference](../reference/events.md).

## Four-contract `ModuleRegistry`

`ModuleRegistry` holds active modules and exposes four contracts:

| Contract | Shape | Registered by | Consumed by |
| --- | --- | --- | --- |
| `commands` | `CommandDef[]` | `@ttt/engine` (`db`, `migrate`), `@ttt/daemon` (`daemon`), `@ttt/harnesses` (`setup`, `hook`), `@ttt/tmux` (`tmux`, `capture`, `quiet`), `@ttt/cli` (mail, session, config, recover) | `TttApp` (mounts enabled Commander trees) |
| `bindingProviders` | `{ kind, priority?, deliver?, isGone?, describe?, discoverRoute?, isScratchTarget? }` | `@ttt/harnesses` (priority `1`: native chats), `@ttt/tmux` (priority `2`: tmux panes) | `DeliveryScheduler`, `ClosedSeatSweep`, `join`, `teammate`, `send` |
| `callerResolvers` | `CallerResolver[]` | `@ttt/harnesses` (chat env), `@ttt/tmux` (pane env) | `CliContext` |
| `configParsers` | `Record<string, ConfigSectionParser>` | `@ttt/tmux` (`"tmux"`), `@ttt/harnesses` (`"harnesses"`) | `DaemonConfig.load()` |

`bindingProviders` are sorted by ascending `priority` when registered, so native harness bindings (priority `1`) run before tmux bindings (priority `2`).

## Capabilities vs events

- **Use a capability** (on `BindingProvider` or `CallerResolver`) when the caller needs a return value, ordering, or an `AbortSignal` — for example, delivering a wake, probing whether a binding is gone, discovering a harness route, or resolving caller identity.
- **Use an event** (on `EventBus`) when a domain fact has already committed and zero or more modules may react independently — for example, cleaning up wake files, stamping a pane label, mirroring unread badges, or streaming updates to `subscribe` clients.

## Optional `@ttt/tmux`

`@ttt/tmux` is controlled by `tmux.enabled` (`true`, `false`, or `"auto"`). `"auto"` checks for the `tmux` binary on `PATH` without spawning a subprocess.

- **Static `configParsers`:** `"tmux"` and `"harnesses"` parsers are registered **before** checking `tmuxEnabled()`. This keeps `DaemonConfig.load()` and `ttt config show|validate` consistent even when tmux is disabled or absent.
- **Runtime gating:** When tmux is disabled, `@ttt/tmux` is never added to the registry. Its CLI subscribers, `bindingProvider`, and `callerResolver` are inactive, and `ttt tmux` reports disabled (exit 2).
- **Environment separation:** The CLI resolves `"auto"` using the caller's `PATH`; the daemon resolves it using its own `PATH`.

## Event catalogs

### CLI events (`CliEventMap` — 6 domain-pure events)

Emitted in-process on the CLI bus and awaited with `bus.flush()` before the command exits. CLI events are never sent over the daemon `subscribe` stream.

| Event | Emitted by | Purpose |
| --- | --- | --- |
| `cli.chat.joined` | `join` command | Signals a committed chat join; `@ttt/harnesses` cleans replaced files and always emits `cli.chat.titled`. `@ttt/tmux` stamps `@ttt_agent` only when replacing inside its session. |
| `cli.chat.titled` | `@ttt/harnesses` | Single trigger for pane labeling (`@ttt_label`), preventing a race with `cli.chat.joined`. |
| `cli.teammate.renamed` | `teammate` command | Signals a committed rename so harnesses re-title the chat and tmux updates its stamp. |
| `cli.teammate.left` | `leave` command | Signals explicit departure so harnesses remove wake/title files and tmux clears `@ttt_agent` on released bindings. |
| `cli.session.renamed` | `session` command | Signals a board session rename so tmux renames its bound session when enabled. |
| `cli.command.finished` | `TttApp` | Reports command completion; tmux mirrors unread counts into `@ttt_unread` badges when `mutating` is true. |

### Daemon events (`DaemonEventMap` — 15 domain-pure events)

Emitted in-process on the daemon bus and fanned out as JSON envelopes to local Unix and remote WebSocket `subscribe` clients. Payloads contain no secrets, private routes, or pane identifiers.

| Group | Events |
| --- | --- |
| Lifecycle (2) | `daemon.started`, `daemon.stopping` |
| Mail (4) | `daemon.mail.sent`, `daemon.mail.read`, `daemon.mail.acked`, `daemon.mail.cancelled` |
| Threads (1) | `daemon.thread.updated` |
| Sessions (2) | `daemon.session.created`, `daemon.session.renamed` |
| Teammates (3) | `daemon.teammate.joined`, `daemon.teammate.renamed`, `daemon.teammate.left` |
| Bindings (1) | `daemon.binding.released` |
| Delivery (2) | `daemon.delivery.attempted`, `daemon.delivery.completed` |

## Join event flow

Standalone source: [event-flow-join.mmd](./diagrams/event-flow-join.mmd).

```mermaid
sequenceDiagram
  participant User as CLI (ttt join)
  participant Join as cli/commands/join
  participant Reg as ModuleRegistry
  participant Daemon as DaemonClient and Daemon
  participant Bus as EventBus (CLI)
  participant Harness as @ttt/harnesses
  participant Tmux as @ttt/tmux (if enabled)

  User->>Join: join session with name and optional --replace
  Join->>Reg: bindingProvider(harness).discoverRoute(settings, chat)
  Reg->>Harness: adapter.discoverRoute(settings, chat)
  Harness-->>Join: route or null
  Join->>Reg: callerResolvers (optional session claim)
  Reg->>Tmux: detect own TMUX_PANE and build claim
  Tmux-->>Join: RegistrationClaim or null
  Join->>Daemon: execute join (payload, registration)
  Daemon-->>Join: committed (actor, changed, handoff, replacedBindings)
  Join->>Bus: emit cli.chat.joined
  par Harness subscriber
    Bus->>Harness: onJoined (cleanup old files and set chat title)
    Harness->>Bus: emit cli.chat.titled (kind, teammate, title)
  and Tmux subscriber (reads own TMUX_PANE)
    Bus->>Tmux: onJoined (stamp @ttt_agent only when replacing in session)
    Bus->>Tmux: onTitled (single label owner on own pane)
  end
  Join->>Bus: flush()
  Join-->>User: joined as SESSION:NAME
```

## Send and wake flow

Standalone source: [event-flow-send-wake.mmd](./diagrams/event-flow-send-wake.mmd).

```mermaid
sequenceDiagram
  participant Sender as CLI (ttt send)
  participant Daemon as Dispatcher (daemon)
  participant Store as SQLite (Board)
  participant DBus as EventBus (Daemon)
  participant Sched as DeliveryScheduler
  participant Native as @ttt/harnesses (priority 1)
  participant Tmux as @ttt/tmux (priority 2)

  Sender->>Daemon: execute send (RegistrationClaim, idempotent requestId)
  Daemon->>Store: single writer transaction (identity, message, receipt, delivery)
  Store-->>Daemon: committed result
  Daemon-->>Sender: OperationReply (short refs TYYYYMMDD-N.seq)
  Daemon->>DBus: emit daemon.mail.sent
  DBus->>Sched: nudge()
  Sched->>Store: claim due batch (skip wait-covered and GUI seats)
  Sched->>Store: recheck live bindings and eligibility
  alt Wait-covered or binding replaced
    Sched->>Store: release to queue (no retry penalty)
  else Eligible delivery
    Sched->>DBus: emit daemon.delivery.attempted
    alt Native chat binding (priority 1)
      Sched->>Native: deliver(attempt, ctx)
      Native-->>Sched: accepted or retry or drop
    else Tmux pane binding (priority 2)
      Sched->>Tmux: deliver(attempt, ctx) with quiet gate (urgent skips)
      Tmux-->>Sched: accepted or retry or drop
    end
    Sched->>Store: finish (stamp notifiedAt, read if accepted as read, or backoff)
    Sched->>DBus: emit daemon.delivery.completed
  end
```

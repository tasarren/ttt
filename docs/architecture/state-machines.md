---
title: State Machines
description: Verified runtime state machines for teammates, mail receipts and delivery, threads, waits, and the daemon lifecycle.
---

# State Machines

`ttt` enforces five core runtime state machines across `@ttt/board` and `@ttt/daemon`. Every transition runs inside a single writer transaction (or the daemon supervisor loop) and emits the matching domain-pure event after commit.

The combined standalone diagram is available at [state-machines.mmd](./diagrams/state-machines.mmd).

## 1. Teammate and binding lifecycle

Owned by `IdentityRepository` and `ClosedSeatSweep`.

- **`Offline` vs `Left`:** When the sweep releases a gone binding or a chat ends without `ttt leave`, `leftAt` remains `null`. A harness hook may auto-rejoin that teammate from its last chat. Running `ttt leave` sets `leftAt` (and any optional `handoff`), which blocks hook auto-rejoin until an explicit `join` or `register`.
- **Handoff consumption:** Rejoining a `Left` teammate clears `leftAt` and returns the stored handoff path once.

```mermaid
stateDiagram-v2
  [*] --> Unregistered
  Unregistered --> Active: join or register (daemon.teammate.joined + cli.chat.joined)
  Active --> Active: join --replace (replaces binding, cleans old wake files)
  Active --> Active: rename (daemon.teammate.renamed + cli.teammate.renamed)
  Active --> Offline: sweep detects gone binding (leftAt stays null, daemon.binding.released)
  Active --> Offline: chat SessionEnd leave (deactivates chat only, leftAt stays null)
  Offline --> Active: hook auto-rejoin via last-chat (allowed when leftAt is null)
  Offline --> Active: explicit join or register (daemon.teammate.joined)
  Active --> Left: explicit ttt leave (sets leftAt and handoff, daemon.teammate.left + cli.teammate.left)
  Offline --> Left: explicit ttt leave (sets leftAt and handoff)
  Left --> Left: hook (no auto-rejoin while leftAt is set)
  Left --> Active: explicit join or register (clears leftAt, consumes handoff once)
```

## 2. Mail receipt and delivery lifecycle

Owned by `NoticeRepository`, `DeliveryRepository`, `WarningRepository`, and `DeliveryScheduler`.

- **Zero-penalty release:** If a recipient opens a `--wait` or replaces a binding between claim and recheck, the delivery returns to `Unread` without consuming a retry attempt.
- **Retry backoff:** Refused deliveries retry with exponential backoff from `100 ms` to `2000 ms`. GUI-marked seats and stale bindings drop safely.
- **Sender warnings:** Unread mail past `warnSeconds` with no notification (`notifiedAt = null`) marks `wakeWarnedAt` once.

```mermaid
stateDiagram-v2
  [*] --> Unread: send, reply, or broadcast (daemon.mail.sent)
  Unread --> Cancelled: sender cancel (daemon.mail.cancelled)
  Unread --> Superseded: TTL expired (settleExpired) or newer replaceKey
  Unread --> Claimed: DeliveryScheduler claims due batch (skips wait-cover and GUI seats)
  Claimed --> Rechecked: recheck fresh eligibility and live bindings
  Rechecked --> Unread: wait-covered or binding replaced (0 retry penalty)
  Rechecked --> Delivering: invoke ordered bindingProviders (daemon.delivery.attempted)
  Delivering --> Notified: wake or paste accepted (stamps notifiedAt, daemon.delivery.completed)
  Delivering --> Read: non-Claude wake accepted with read=true (daemon.delivery.completed)
  Delivering --> Unread: refused (retry 100ms-2000ms) or dropped (GUI/stale)
  Unread --> Warned: unread past warnSeconds with notifiedAt=null
  Warned --> Read: recipient read (daemon.mail.read)
  Unread --> Read: recipient read (daemon.mail.read)
  Notified --> Read: recipient read (daemon.mail.read)
  Read --> Acked: ack or ack-all (daemon.mail.acked)
  Cancelled --> [*]
  Superseded --> [*]
  Acked --> [*]
```

## 3. Thread lifecycle

Owned by `ThreadRepository`.

- Threads auto-close after 24 hours of inactivity when no reply is owed.
- A participant can explicitly close, reopen, or reply with `--reopen`.

```mermaid
stateDiagram-v2
  [*] --> Open: send or broadcast starts new thread
  Open --> Open: reply, send, participant add, or title update (daemon.thread.updated)
  Open --> Closed: participant close (daemon.thread.updated)
  Open --> Closed: idle auto-close after 24h with no owed reply
  Closed --> Open: participant reopen or reply with --reopen (daemon.thread.updated)
```

## 4. Wait lifecycle

Owned by `WaitRepository`.

- Blocking reads (`read --wait`, `send --wait`, `reply --wait`) record a durable wait row.
- Mutual waits are rejected or interrupted so two teammates never deadlock.
- Timeouts never change message receipts.

```mermaid
stateDiagram-v2
  [*] --> WaitActive: wait or send --wait opened (passes idle-exit and mutual-wait guards)
  WaitActive --> WaitActive: wait-claim by new socket (bumps generation)
  WaitActive --> Arrived: nonempty linked read (clears claim, resets idle streak)
  WaitActive --> TimedOut: wait-finish timed-out (bumps idle streak for any-wait)
  WaitActive --> Interrupted: mutual-wait detected or wait-finish interrupted (resets idle streak)
  Arrived --> [*]
  TimedOut --> [*]
  Interrupted --> [*]
```

## 5. Daemon lifecycle

Owned by `HomeOwnership`, `guardian.ts`, and `DaemonServer` (`serve.ts`).

- The guardian supervises candidate startup and validates runtime config before replacing a running daemon.
- On shutdown, the owner stops the scheduler, sweep, and WebSocket listener, closes sockets, and releases the SQLite lifetime lock under a 10-second watchdog.

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Starting: guardian spawns candidate, registers static configParsers, runs DaemonConfig.load
  Starting --> Unavailable: worker fatal error (RESTORE_REQUIRED or MIGRATION_REQUIRED)
  Starting --> Ready: lock acquired, workers up, modules registered, optional WS up (daemon.started)
  Ready --> Draining: stop request, SIGTERM/SIGINT, or worker exit (daemon.stopping)
  Unavailable --> Draining: stop request or signal (daemon.stopping)
  Draining --> Stopped: scheduler/sweep/WS stopped, sockets closed, lock released (10s watchdog)
  Stopped --> [*]
```

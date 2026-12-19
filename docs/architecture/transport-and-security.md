---
title: Transport and Security
description: Local Unix socket, optional remote WebSocket listener, Bearer authentication, reverse proxy/TLS, framing bounds, and JSON-only config parsing.
---

# Transport and Security

Every CLI command and SDK client communicates with the daemon over the same LF-delimited JSON protocol, regardless of whether the transport is a local Unix domain socket or an optional remote WebSocket.

For configuration keys and bounds, see [Config Reference](../reference/config.md). For SDK setup examples, see [SDK and Remote](../guide/sdk-and-remote.md).

## Topology

Standalone source: [transport-topology.mmd](./diagrams/transport-topology.mmd).

```mermaid
flowchart LR
  localCli["Local CLI (ttt)"]
  remoteCli["Remote CLI (TTT_REMOTE_URL)"]
  browser["Browser / Third-Party Client (WHATWG WS)"]
  proxy["Reverse Proxy (Traefik / Nginx TLS)"]

  subgraph Host["Daemon Host"]
    unixSock["Unix Domain Socket (owner-only)"]
    wsListener["RemoteWsServer (ws / wss, disabled by default)"]
    authGate["Bearer Auth Gate (timingSafeEqual, 5s frame timeout)"]
    dispatcher["Dispatcher (1 writer + 2 reader lanes)"]
    worker["SQLite Worker (Board + EngineStore)"]
    dBus["EventBus (DaemonEventMap)"]
    sched["DeliveryScheduler + ClosedSeatSweep"]
  end

  localCli -- "LF-delimited JSON (<= 8 MiB frame)" --> unixSock
  remoteCli -- "Authorization: Bearer token (upgrade)" --> proxy
  browser -- "First-frame op: auth (no custom headers)" --> proxy
  proxy -- "ws or wss" --> wsListener
  wsListener --> authGate
  unixSock --> dispatcher
  authGate -- "WsSocketAdapter Duplex" --> dispatcher
  dispatcher --> worker
  dispatcher --> dBus
  dBus -- "daemon.mail.sent" --> sched
  dBus -- "subscribe JSON EventEnvelope" --> unixSock
  dBus -- "subscribe JSON EventEnvelope" --> wsListener
```

## Transports

### Local Unix domain socket

- Enabled by default for every local daemon instance inside the configured `TTT_HOME`.
- Guarded by `HomeOwnership`'s POSIX lifetime lock on `owner.db`. Only separate clients may probe `owner.db`.
- Owned socket cleanup runs only after the SQLite worker exits and listeners close.

### Optional remote WebSocket (`RemoteWsServer`)

- **Disabled by default.** Enabling it requires a non-empty `remote.token`; otherwise startup fails with exit code 2.
- Adapts each authenticated `WebSocket` into a `Duplex` stream (`WsSocketAdapter`) carrying LF-delimited frames, so `Dispatcher` processes Unix and WebSocket connections identically.
- Non-upgrade HTTP requests receive `426 Upgrade Required`.
- Connections above `maxConnections` are rejected with `503 Service Unavailable`.
- **Client selection:** `@ttt/daemon-client` chooses WebSocket when `TTT_REMOTE_URL` and `TTT_REMOTE_TOKEN` are set, otherwise Unix socket.

## Authentication and TLS

`RemoteWsServer` checks tokens with constant-time comparison (`crypto.timingSafeEqual`) and supports two client paths:

1. **HTTP upgrade header (CLI and server SDKs):** Send `Authorization: Bearer <token>` on the WebSocket upgrade request. Missing or invalid tokens fail immediately with `401 Unauthorized`.
2. **First-frame auth (browser WHATWG WebSockets):** If no `Authorization` header is present, the server accepts the upgrade and requires the first message within `5 seconds` to be:
   ```json
   { "v": 1, "callId": "<uuid>", "op": "auth", "token": "<token>" }
   ```
   Invalid, malformed, or timed-out auth frames receive an `Unauthorized` error frame and close with code `4401`.

TLS options:

- **Native TLS:** Configure `remote.tls.cert` and `remote.tls.key` to serve `wss://` directly from the daemon.
- **Reverse proxy:** Run plain `ws://` on loopback behind Traefik, Nginx, or Caddy terminating TLS at the edge.

## Dispatcher lanes and framing bounds

`Dispatcher` routes versioned calls onto one fair single-writer lane and two reader lanes:

| Limit | Value | Purpose |
| --- | --- | --- |
| Ordinary frame size | `8 MiB` max | Bounds partial, queued, and executing input before admission. |
| Stream body chunk | `64 KiB` max | Ordered offset and digest validation for large message bodies. |
| Per-socket output | `8 MiB` + `64 KiB` control slot | Reserves space before posting work and keeps control responses responsive. |
| Global output cap | `64 MiB` (incl. `8 MiB` control headroom) | Prevents slow subscribers from exhausting daemon memory. |
| Control wire snapshot | `64 KiB` max | Bounds `op: "config"` snapshots returned by the daemon control socket. |

- Disconnecting does **not** cancel an admitted mutation.
- Request recovery envelopes in `@ttt/daemon-client` persist canonical immutable requests before dispatch and reconcile retained results by ID.

## Config isolation and JSON-only `configParsers`

- **Single env reader:** Application `process.env` reads live solely in `packages/daemon/src/config/env.ts` (`callerEnv`).
- **Daemon-owned snapshot:** Ordinary CLI commands do not read or hash `config.jsonc` / `config.json` directly. They fetch the active snapshot (`configRevision`, `instanceId`, parsed settings) from the daemon control socket and bind follow-up requests to that snapshot.
- **JSON-only module parsers:** Every `ConfigSectionParser` registered under `configParsers` (such as `"tmux"` and `"harnesses"`) **must return strictly JSON-serializable data**. For example, regex patterns are stored as `{ source, flags }` and compiled lazily inside `@ttt/harnesses` so `op: "config"` never serializes a `RegExp` to `{}`.
- **Restart validation:** `daemon restart` validates the disk config before stopping the running daemon and starts the replacement with that exact validated snapshot.
- **Event redaction:** `DaemonEventMap` payloads streamed over `subscribe` never include tokens, secrets, private harness routes, or tmux pane IDs.

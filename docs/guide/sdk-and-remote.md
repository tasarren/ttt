---
title: SDK and remote access
description: Use @tasarren/ttt/{client,events,core} from Node.js programs and connect to the ttt daemon over WebSocket with Bearer auth and TLS.
---

# SDK and remote access

Other Node.js programs can connect to a `ttt` daemon over its local Unix socket or an optional WebSocket listener, execute operations, query mailboxes, and subscribe to domain-pure events.

For full API signatures, see the generated [API reference](../reference/api/). For transport framing and security details, see [Transport and security](../architecture/transport-and-security.md).

## Public subpath exports

| Import | Purpose | Runtime deps |
| --- | --- | --- |
| `@tasarren/ttt/client` | `connectDaemon` (Unix socket or WebSocket), `execute`, `query`, `records`, `subscribe` | 0 `commander`, 0 `zod` |
| `@tasarren/ttt/events` | `EventBus` and JSON event envelope types | None |
| `@tasarren/ttt/core` | Shared request/result types, event maps, errors, vocabularies, and module contracts | 0 `commander`, 0 `zod` in root barrel |

## Subscribing to daemon events

The daemon publishes 15 domain-pure JSON event envelopes (`type`, `timestamp`, `source`, `payload`) to `subscribe` clients over Unix socket or WebSocket, with optional type filtering:

- **Lifecycle:** `daemon.started`, `daemon.stopping`
- **Mail:** `daemon.mail.sent`, `daemon.mail.read`, `daemon.mail.acked`, `daemon.mail.cancelled`
- **Threads:** `daemon.thread.updated`
- **Sessions:** `daemon.session.created`, `daemon.session.renamed`
- **Teammates:** `daemon.teammate.joined`, `daemon.teammate.renamed`, `daemon.teammate.left`
- **Bindings:** `daemon.binding.released`
- **Delivery:** `daemon.delivery.attempted`, `daemon.delivery.completed`

Payloads contain no secrets, wake routes, or pane details. See the generated [Events reference](../reference/events.md) for every payload shape.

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

## Remote WebSocket listener

The daemon always listens on its local Unix socket. To accept remote clients over WebSocket, enable the `remote` section in `~/.ttt/config.jsonc` and restart the daemon:

```jsonc
{
  "remote": {
    "enabled": true,
    "host": "127.0.0.1",               // bind address (default 127.0.0.1)
    "port": 7337,                      // 0 picks a free port
    "token": "long-random-secret",     // required when enabled
    "tls": {
      "cert": "/path/to/cert.pem",     // optional: native wss://
      "key": "/path/to/key.pem"
    }
  }
}
```

See the [Configuration reference](../reference/config.md) for all validation bounds.

### Client environment variables

The CLI and client transport switch to WebSocket when these environment variables are set:

- `TTT_REMOTE_URL`: `ws://HOST:PORT` or `wss://HOST:PORT`.
- `TTT_REMOTE_TOKEN`: Bearer token sent in the `Authorization: Bearer <token>` header.

### Security and reverse proxy / TLS

- **Treat the token like a password:** it grants full mailbox access for that `TTT_HOME`.
- **Use TLS outside loopback:** when `tls` is omitted, keep `host` bound to `127.0.0.1` or place the listener behind a reverse proxy (for example Traefik or Nginx) that terminates TLS and forwards WebSocket upgrades.
- **Restart to apply:** config changes take effect only after a validated `ttt daemon restart`.
- **No secret leaks:** module `configParsers` stay strictly JSON-serializable, and event envelopes exclude credentials, wake routes, and pane details.

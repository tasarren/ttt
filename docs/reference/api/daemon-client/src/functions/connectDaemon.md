---
title: "Function: connectDaemon()"
description: "Generated TypeDoc API reference for Function: connectDaemon()."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / connectDaemon

# Function: connectDaemon()

```ts
function connectDaemon(options): Promise<TttDaemonClient>;
```

Connect to a local Unix socket or remote WebSocket daemon and return a `TttDaemonClient`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `options` | [`TransportOptions`](../type-aliases/TransportOptions.md) |

## Returns

`Promise`\<[`TttDaemonClient`](../classes/TttDaemonClient.md)\>

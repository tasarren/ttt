---
title: "daemon-client/src"
description: "Generated TypeDoc API reference for daemon-client/src."
---
[**ttt Public API**](../../index.md)

***

[ttt Public API](../../index.md) / daemon-client/src

# daemon-client/src

## Classes

| Class | Description |
| ------ | ------ |
| [RecoveryOutput](classes/RecoveryOutput.md) | Successful output means every byte reached the writable callback, not that a human consumed it. Any failure or stall is sticky: no later write, success report or envelope cleanup can follow it. |
| [RecoveryStore](classes/RecoveryStore.md) | Durable client-side request envelope store (`<home>/recovery/pending/<incarnation>/<requestId>.json`). Zero dependency on `@ttt/board` or `@ttt/daemon`. |
| [TttDaemonClient](classes/TttDaemonClient.md) | High-level daemon client over any `ClientTransport` (Unix domain socket or remote WebSocket). Zero dependency on `@ttt/engine`, `@ttt/board`, `@ttt/daemon`, `@ttt/tmux`, or `@ttt/harnesses`. |
| [UnixSocketTransport](classes/UnixSocketTransport.md) | Line-delimited JSON transport over a local Unix domain socket. |
| [WebSocketTransport](classes/WebSocketTransport.md) | Remote WebSocket (`ws://` / `wss://`) transport supporting both `Authorization: Bearer <token>` on upgrade and first-frame `{ op: "auth", token }` fallback. |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [InvokeOptions](interfaces/InvokeOptions.md) | - |

## Type Aliases

| Type Alias | Description |
| ------ | ------ |
| [RecordRef](type-aliases/RecordRef.md) | Compact identity of one published envelope, kept instead of its full text for deferred cleanup. |
| [RecoveryItem](type-aliases/RecoveryItem.md) | - |
| [RecoveryPage](type-aliases/RecoveryPage.md) | - |
| [SavedRequest](type-aliases/SavedRequest.md) | - |
| [TransportOptions](type-aliases/TransportOptions.md) | - |
| [UnixTransportOptions](type-aliases/UnixTransportOptions.md) | - |
| [WsAuthMode](type-aliases/WsAuthMode.md) | - |
| [WsTransportOptions](type-aliases/WsTransportOptions.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [connectDaemon](functions/connectDaemon.md) | Connect to a local Unix socket or remote WebSocket daemon and return a `TttDaemonClient`. |
| [createRecordsClient](functions/createRecordsClient.md) | High-level RecordsClient over a `DaemonClient`. |
| [createTransport](functions/createTransport.md) | - |
| [invokeWithRecovery](functions/invokeWithRecovery.md) | Durable mutation invocation: persists the canonical request envelope before dispatch (unless already `saved`), renders complete output, and removes the envelope only after output succeeds. |
| [recordRef](functions/recordRef.md) | - |

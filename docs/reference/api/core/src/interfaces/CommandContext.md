---
title: "Interface: CommandContext"
description: "Generated TypeDoc API reference for Interface: CommandContext."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / CommandContext

# Interface: CommandContext

Shared execution context passed to module-owned CLI commands.

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-actor"></a> `actor` | [`ActorRef`](../type-aliases/ActorRef.md) \| `null` | - |
| <a id="property-adoptclaims"></a> `adoptClaims?` | (`resolved`) => `Promise`\<`void`\> | - |
| <a id="property-binpath"></a> `binPath` | `string` | - |
| <a id="property-bus"></a> `bus` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`CliEventMap`](../type-aliases/CliEventMap.md)\> | - |
| <a id="property-claim"></a> `claim` | [`RegistrationClaimV1`](../type-aliases/RegistrationClaimV1.md) \| `null` | - |
| <a id="property-claimed"></a> `claimed` | `boolean` | - |
| <a id="property-client"></a> `client` | [`DaemonClient`](DaemonClient.md) \| `null` | - |
| <a id="property-connect"></a> `connect?` | () => `Promise`\<`void`\> | Opens the daemon connection behind `client` and `records`; absent when the root offers none. |
| <a id="property-ensureregistered"></a> `ensureRegistered?` | () => `Promise`\<[`ActorRef`](../type-aliases/ActorRef.md)\> | - |
| <a id="property-records"></a> `records` | [`RecordsClient`](RecordsClient.md) \| `null` | - |
| <a id="property-sendername"></a> `senderName` | `string` | - |
| <a id="property-session"></a> `session` | `string` | - |
| <a id="property-settings"></a> `settings` | [`Settings`](../type-aliases/Settings.md) | - |
| <a id="property-snapshot"></a> `snapshot` | [`SnapshotRef`](SnapshotRef.md) \| `null` | - |
| <a id="property-stderr"></a> `stderr` | `WritableStream` | - |
| <a id="property-stdin"></a> `stdin` | `ReadableStream` | - |
| <a id="property-stdout"></a> `stdout` | `WritableStream` | - |

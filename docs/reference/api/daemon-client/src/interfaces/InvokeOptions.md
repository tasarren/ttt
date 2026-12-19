---
title: "Interface: InvokeOptions"
description: "Generated TypeDoc API reference for Interface: InvokeOptions."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / InvokeOptions

# Interface: InvokeOptions

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-client"></a> `client` | [`DaemonClient`](../../../core/src/interfaces/DaemonClient.md) | - |
| <a id="property-output"></a> `output?` | [`RecoveryOutput`](../classes/RecoveryOutput.md) | - |
| <a id="property-registration"></a> `registration?` | \| [`RegistrationV1`](../../../core/src/type-aliases/RegistrationV1.md) \| `null` | - |
| <a id="property-render"></a> `render?` | (`reply`) => `string` \| `Promise`\<`string`\> | - |
| <a id="property-request"></a> `request` | [`RequestV1`](../../../core/src/type-aliases/RequestV1.md) | - |
| <a id="property-saved"></a> `saved?` | [`SavedRequest`](../type-aliases/SavedRequest.md) | Already-published envelope (used by `recover retry` so it never re-publishes). |
| <a id="property-sink"></a> `sink?` | [`BodySink`](../../../core/src/type-aliases/BodySink.md) | - |
| <a id="property-store"></a> `store` | [`RecoveryStore`](../classes/RecoveryStore.md) | - |

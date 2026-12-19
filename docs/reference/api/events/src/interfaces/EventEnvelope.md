---
title: "Interface: EventEnvelope\<TType, TPayload\>"
description: "Generated TypeDoc API reference for Interface: EventEnvelope\<TType, TPayload\>."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [events/src](../index.md) / EventEnvelope

# Interface: EventEnvelope\<TType, TPayload\>

JSON-serializable envelope emitted by `EventBus` and streamed over daemon `subscribe`.

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-ttype"></a> `TType` *extends* `string` | `string` |
| <a id="type-parameter-tpayload"></a> `TPayload` | `unknown` |

## Properties

| Property | Modifier | Type |
| ------ | ------ | ------ |
| <a id="property-payload"></a> `payload` | `readonly` | `TPayload` |
| <a id="property-source"></a> `source` | `readonly` | `string` |
| <a id="property-timestamp"></a> `timestamp` | `readonly` | `string` |
| <a id="property-type"></a> `type` | `readonly` | `TType` |

---
title: "Type Alias: EventHandler\<TType, TPayload\>"
description: "Generated TypeDoc API reference for Type Alias: EventHandler\<TType, TPayload\>."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [events/src](../index.md) / EventHandler

# Type Alias: EventHandler\<TType, TPayload\>

```ts
type EventHandler<TType, TPayload> = (envelope) => void | Promise<void>;
```

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-ttype"></a> `TType` *extends* `string` | `string` |
| <a id="type-parameter-tpayload"></a> `TPayload` | `unknown` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `envelope` | [`EventEnvelope`](../interfaces/EventEnvelope.md)\<`TType`, `TPayload`\> |

## Returns

`void` \| `Promise`\<`void`\>

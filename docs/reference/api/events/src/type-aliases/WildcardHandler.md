---
title: "Type Alias: WildcardHandler\<TMap\>"
description: "Generated TypeDoc API reference for Type Alias: WildcardHandler\<TMap\>."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [events/src](../index.md) / WildcardHandler

# Type Alias: WildcardHandler\<TMap\>

```ts
type WildcardHandler<TMap> = (envelope) => void | Promise<void>;
```

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tmap"></a> `TMap` *extends* [`EventMap`](EventMap.md) |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `envelope` | [`AnyEventEnvelope`](AnyEventEnvelope.md)\<`TMap`\> |

## Returns

`void` \| `Promise`\<`void`\>

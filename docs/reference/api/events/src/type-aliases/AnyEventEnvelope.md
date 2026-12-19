---
title: "Type Alias: AnyEventEnvelope\<TMap\>"
description: "Generated TypeDoc API reference for Type Alias: AnyEventEnvelope\<TMap\>."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [events/src](../index.md) / AnyEventEnvelope

# Type Alias: AnyEventEnvelope\<TMap\>

```ts
type AnyEventEnvelope<TMap> = { [K in keyof TMap & string]: EventEnvelope<K, TMap[K]> }[keyof TMap & string];
```

Union of all typed envelopes for a given event map.

## Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-tmap"></a> `TMap` *extends* [`EventMap`](EventMap.md) |

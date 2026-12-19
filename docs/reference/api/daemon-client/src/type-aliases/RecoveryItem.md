---
title: "Type Alias: RecoveryItem"
description: "Generated TypeDoc API reference for Type Alias: RecoveryItem."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / RecoveryItem

# Type Alias: RecoveryItem

```ts
type RecoveryItem = object;
```

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-actor"></a> `actor` | [`ActorRef`](../../../core/src/type-aliases/ActorRef.md) \| `null` |
| <a id="property-condition"></a> `condition` | `"pending"` \| `"staging"` \| `"invalid"` \| `"changed"` |
| <a id="property-incarnation"></a> `incarnation` | `string` \| `null` |
| <a id="property-op"></a> `op` | \| [`RequestV1`](../../../core/src/type-aliases/RequestV1.md)\[`"op"`\] \| `null` |
| <a id="property-path"></a> `path` | `string` |
| <a id="property-reason"></a> `reason` | `string` \| `null` |
| <a id="property-requestid"></a> `requestId` | `string` \| `null` |
| <a id="property-targets"></a> `targets` | [`ActorRef`](../../../core/src/type-aliases/ActorRef.md)[] |
| <a id="property-targetsremaining"></a> `targetsRemaining` | `number` \| `null` |

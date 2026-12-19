---
title: "Type Alias: BodySink"
description: "Generated TypeDoc API reference for Type Alias: BodySink."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / BodySink

# Type Alias: BodySink

```ts
type BodySink = (messageId, bytes) => void | Promise<void>;
```

Receives each validated body slice of a streamed result, in order.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `messageId` | `string` |
| `bytes` | `Buffer` |

## Returns

`void` \| `Promise`\<`void`\>

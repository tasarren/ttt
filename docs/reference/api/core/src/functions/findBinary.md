---
title: "Function: findBinary()"
description: "Generated TypeDoc API reference for Function: findBinary()."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / findBinary

# Function: findBinary()

```ts
function findBinary(bin, pathEnv): Promise<string | undefined>;
```

The first word of `bin` resolved like a shell would: absolute/path as is, else each PATH entry (no subprocess).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `bin` | `string` |
| `pathEnv` | `string` \| `undefined` |

## Returns

`Promise`\<`string` \| `undefined`\>

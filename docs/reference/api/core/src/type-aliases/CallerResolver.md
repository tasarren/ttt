---
title: "Type Alias: CallerResolver"
description: "Generated TypeDoc API reference for Type Alias: CallerResolver."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / CallerResolver

# Type Alias: CallerResolver

```ts
type CallerResolver = (env, ctx) => Promise<ResolvedCaller | null>;
```

## Parameters

| Parameter | Type |
| ------ | ------ |
| `env` | [`CallerEnv`](../interfaces/CallerEnv.md) |
| `ctx` | [`CommandContext`](../interfaces/CommandContext.md) |

## Returns

`Promise`\<[`ResolvedCaller`](../interfaces/ResolvedCaller.md) \| `null`\>

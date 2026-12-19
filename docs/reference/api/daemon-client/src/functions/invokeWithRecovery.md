---
title: "Function: invokeWithRecovery()"
description: "Generated TypeDoc API reference for Function: invokeWithRecovery()."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / invokeWithRecovery

# Function: invokeWithRecovery()

```ts
function invokeWithRecovery(options): Promise<OperationReply>;
```

Durable mutation invocation: persists the canonical request envelope before dispatch (unless already `saved`),
renders complete output, and removes the envelope only after output succeeds.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `options` | [`InvokeOptions`](../interfaces/InvokeOptions.md) |

## Returns

`Promise`\<[`OperationReply`](../../../core/src/type-aliases/OperationReply.md)\>

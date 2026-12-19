---
title: "Type Alias: ControlRequest"
description: "Generated TypeDoc API reference for Type Alias: ControlRequest."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ControlRequest

# Type Alias: ControlRequest

```ts
type ControlRequest = object & (
  | {
  op: "status";
}
  | {
  op: "config";
}
  | {
  instanceId: string;
  op: "stop";
});
```

## Type Declaration

### callId

```ts
callId: string;
```

### v

```ts
v: 1;
```

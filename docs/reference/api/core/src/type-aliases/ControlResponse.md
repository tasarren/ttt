---
title: "Type Alias: ControlResponse"
description: "Generated TypeDoc API reference for Type Alias: ControlResponse."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ControlResponse

# Type Alias: ControlResponse

```ts
type ControlResponse = 
  | StatusResponse
  | ConfigResponse
  | {
  callId: string;
  instanceId: string;
  kind: "stop";
  state: "draining";
  v: 1;
}
  | {
  callId: string | null;
  code: ControlCode;
  instanceId: string;
  kind: "error";
  v: 1;
};
```

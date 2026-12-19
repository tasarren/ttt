---
title: "Type Alias: BindingNotice"
description: "Generated TypeDoc API reference for Type Alias: BindingNotice."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / BindingNotice

# Type Alias: BindingNotice

```ts
type BindingNotice = 
  | {
  bindingId: string;
  state: "stale";
}
  | {
  actor: IdentityViewV1;
  bindingId: string;
  eligible: number;
  remainingThreads: number;
  state: "active";
  suppressed: number;
  threads: ThreadNotice[];
  urgent: number;
  waking: number;
};
```

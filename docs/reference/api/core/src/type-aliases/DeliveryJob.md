---
title: "Type Alias: DeliveryJob"
description: "Generated TypeDoc API reference for Type Alias: DeliveryJob."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / DeliveryJob

# Type Alias: DeliveryJob

```ts
type DeliveryJob = 
  | {
  op: "claim";
  panes: boolean;
  recipients: number;
  wake: boolean;
  window: QuietWindow;
}
  | {
  bindingId: string;
  op: "recheck";
  targetBindingId?: string;
  token: string;
}
  | {
  accepted: string[];
  bindingId: string;
  op: "finish";
  read?: boolean;
  rest: "retry" | "drop";
  targetBindingId?: string;
  token: string;
}
  | {
  descriptor: string;
  kind: "tmux" | "antigravity";
  op: "release";
}
  | {
  op: "reset";
}
  | {
  op: "seats";
};
```

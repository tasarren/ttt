---
title: "Type Alias: DeliveryResult"
description: "Generated TypeDoc API reference for Type Alias: DeliveryResult."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / DeliveryResult

# Type Alias: DeliveryResult

```ts
type DeliveryResult = 
  | {
  attempts: DeliveryAttempt[];
  nextMs: number | null;
  op: "claim";
}
  | {
  attempt: RecheckedAttempt | null;
  op: "recheck";
}
  | {
  completed: number;
  dropped: number;
  op: "finish";
  retried: number;
}
  | {
  op: "release";
  released: number;
}
  | {
  cleared: number;
  op: "reset";
}
  | {
  op: "seats";
  seats: object[];
};
```

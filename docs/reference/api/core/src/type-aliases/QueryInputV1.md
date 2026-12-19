---
title: "Type Alias: QueryInputV1"
description: "Generated TypeDoc API reference for Type Alias: QueryInputV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / QueryInputV1

# Type Alias: QueryInputV1

```ts
type QueryInputV1 = 
  | {
  input: {
     actor: ActorRef;
     after: PageKeyV1 | null;
     from: ActorRef | null;
     headersOnly: boolean;
     latest: boolean;
     max: number;
     only: string[] | null;
  };
  op: "peek";
}
  | {
  input: {
     actor: ActorRef;
  };
  op: "inbox";
}
  | {
  input: {
     afterPosition: number | null;
     max: number;
     messageId: string;
  };
  op: "status";
}
  | {
  input: {
     after: PageKeyV1 | null;
     headersOnly: boolean;
     max: number;
     messageId: string;
  };
  op: "thread";
}
  | {
  input: {
     actor: ActorRef;
     max: number;
     participant: string | null;
     poster: string | null;
     session: string;
     staleMinutes: number;
     state: ThreadFilterState | null;
  };
  op: "threads";
}
  | {
  input: NoticesInput;
  op: "notices";
}
  | {
  input: {
     session: string | null;
  };
  op: "directory";
}
  | {
  input: {
     descriptor: string;
     kind: string;
  };
  op: "last-chat";
};
```

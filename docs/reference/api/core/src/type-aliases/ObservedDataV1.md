---
title: "Type Alias: ObservedDataV1"
description: "Generated TypeDoc API reference for Type Alias: ObservedDataV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ObservedDataV1

# Type Alias: ObservedDataV1

```ts
type ObservedDataV1 = 
  | {
  data: {
     actor: IdentityViewV1;
     cancelled: number;
     items: PeekItemV1[];
     matching: number;
     next: PageKeyV1 | null;
     remaining: number;
     unread: number;
  };
  op: "peek";
}
  | {
  data: {
     actor: IdentityViewV1;
     counts: Record<ReceiptState, number>;
     eligibleUnread: number;
  };
  op: "inbox";
}
  | {
  data: {
     message: MessageHeaderV1;
     nextPosition: number | null;
     receipts: StatusItemV1[];
     remaining: number;
  };
  op: "status";
}
  | {
  data: {
     closedAt: string | null;
     closedBy: IdentityViewV1 | null;
     creatorSessionId: string | null;
     messages: (
        | MessageViewV1
       | MessageHeaderV1)[];
     next: PageKeyV1 | null;
     ref: string | null;
     remaining: number;
     rootSender: IdentityViewV1 | null;
     state: "open" | "closed";
     subject: string | null;
     threadId: string;
  };
  op: "thread";
}
  | {
  data: ThreadsDataV1;
  op: "threads";
}
  | {
  data: NoticesData;
  op: "notices";
}
  | {
  data: DirectoryDataV1;
  op: "directory";
}
  | {
  data: {
     active: boolean;
     teammate: IdentityViewV1 | null;
  };
  op: "last-chat";
};
```

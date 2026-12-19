---
title: "Type Alias: ResultDataV1"
description: "Generated TypeDoc API reference for Type Alias: ResultDataV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ResultDataV1

# Type Alias: ResultDataV1

```ts
type ResultDataV1 = 
  | {
  data: {
     message: MessageViewV1;
     receipts: ReceiptViewV1[];
     replaced: object[];
     wait?: {
        deadline: WaitDeadlineV1;
        durationMs: number;
        waitId: string;
     };
  };
  op: "send" | "reply" | "broadcast";
}
  | {
  data: {
     actor: IdentityViewV1;
     deadline: WaitDeadlineV1 | null;
     durationMs: number;
     emptyStreak: number;
     outcome: "waiting" | "idle-exit";
     policy: "default" | "explicit";
     waitId: string;
  };
  op: "wait";
}
  | {
  data: WaitViewV1;
  op: "wait-claim" | "wait-finish";
}
  | {
  data: {
     actor: IdentityViewV1;
  };
  op: "register";
}
  | {
  data: {
     actor: IdentityViewV1;
     bindingId: string;
     changed: boolean;
     handoff: string | null;
  };
  op: "join";
}
  | {
  data: {
     actor: IdentityViewV1;
     changed: boolean;
     panes: string[];
  };
  op: "leave";
}
  | {
  data: {
     actor: IdentityViewV1;
     changed: boolean;
     previousName: string | null;
  };
  op: "rename";
}
  | {
  data: {
     changed: boolean;
     session: SessionViewV1;
  };
  op: "session-create";
}
  | {
  data: {
     changed: boolean;
     previous: string;
     session: SessionViewV1;
     tmux:   | {
        sessionId: string;
        socketPath: string;
      }
        | null;
  };
  op: "session-rename";
}
  | {
  data: {
     actor: IdentityViewV1;
     warnings: object[];
  };
  op: "warnings";
}
  | {
  data: {
     changed: boolean;
     thread: ThreadSummaryV1;
  };
  op: "thread-update";
}
  | {
  data: {
     actor: IdentityViewV1;
     cancelled: number;
     empty: boolean;
     items: object[];
     remaining: number;
     selection: "oldest" | "latest";
  };
  op: "read";
}
  | {
  data: {
     receipt: ReceiptViewV1;
  };
  op: "ack";
}
  | {
  data: {
     actor: IdentityViewV1;
     cursor: BulkCursorV1<number> | null;
     receipts: ReceiptViewV1[];
     skipped?: string[];
  };
  op: "ack-all";
}
  | {
  data: {
     actor: IdentityViewV1;
     cursor:   | BulkCursorV1<{
        position: number;
        storeSeq: number;
      }>
        | null;
     items: object[];
  };
  op: "cancel";
};
```

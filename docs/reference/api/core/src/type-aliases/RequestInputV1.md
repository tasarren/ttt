---
title: "Type Alias: RequestInputV1"
description: "Generated TypeDoc API reference for Type Alias: RequestInputV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RequestInputV1

# Type Alias: RequestInputV1

```ts
type RequestInputV1 = 
  | {
  input: MessageOptionsV1 & ThreadChoiceV1 & object;
  op: "send";
}
  | {
  input: MessageOptionsV1 & ThreadChoiceV1 & object;
  op: "broadcast";
}
  | {
  input: MessageOptionsV1 & object;
  op: "reply";
}
  | {
  input: {
     actor: ActorRef;
     audit: AuditV1;
     latest: boolean;
     max: number;
     only: string[] | null;
     waitId?: string;
  };
  op: "read";
}
  | {
  input: {
     actor: ActorRef;
     policy: WaitPolicyV1;
     timeoutSeconds: number | null;
     waitId: string;
  };
  op: "wait";
}
  | {
  input: {
     actor: ActorRef;
     waitId: string;
  };
  op: "wait-claim";
}
  | {
  input: {
     actor: ActorRef;
  };
  op: "register";
}
  | {
  input: {
     actor: ActorRef;
     bootId: string | null;
     chat: string;
     harness: ChatKind;
     replace: boolean;
     route: string | null;
     session: string;
     teammate: string;
  };
  op: "join";
}
  | {
  input: {
     actor: ActorRef;
     chat: string | null;
     handoff: string | null;
  };
  op: "leave";
}
  | {
  input: {
     actor: ActorRef;
     name: string;
  };
  op: "rename";
}
  | {
  input: {
     actor: ActorRef;
     name: string;
  };
  op: "session-create";
}
  | {
  input: {
     actor: ActorRef;
     from: string;
     to: string;
  };
  op: "session-rename";
}
  | {
  input: {
     actor: ActorRef;
     bindingId: string | null;
     maxBytes: number | null;
     warnSeconds: number;
  };
  op: "warnings";
}
  | {
  input: {
     action: "title" | "close" | "reopen";
     actor: ActorRef;
     threadId: string;
     title: string | null;
  };
  op: "thread-update";
}
  | {
  input: {
     actor: ActorRef;
     outcome: "timed-out" | "interrupted";
     waitId: string;
  };
  op: "wait-finish";
}
  | {
  input: {
     actor: ActorRef;
     audit: AuditV1;
     messageId: string;
     note: string | null;
  };
  op: "ack";
}
  | {
  input: {
     actor: ActorRef;
     audit: AuditV1;
     note: string | null;
     previousRequestId: string | null;
  };
  op: "ack-all";
}
  | {
  input: {
     actor: ActorRef;
     audit: AuditV1;
     previousRequestId: string | null;
     selection:   | {
        kind: "ids";
        messageIds: string[];
      }
        | {
        kind: "replace";
        replaceKey: string;
      };
  };
  op: "cancel";
};
```

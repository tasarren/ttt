---
title: "Type Alias: RecordsRequestV1"
description: "Generated TypeDoc API reference for Type Alias: RecordsRequestV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RecordsRequestV1

# Type Alias: RecordsRequestV1

```ts
type RecordsRequestV1 = 
  | {
  op: "layout-list";
}
  | {
  name: string;
  op: "layout-get";
}
  | {
  input: SavedLayoutInput;
  name: string;
  op: "layout-put";
}
  | {
  name: string;
  op: "layout-delete";
}
  | {
  op: "session-get";
  session: string;
}
  | {
  input: SavedContent;
  op: "session-put";
  session: string;
};
```

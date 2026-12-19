---
title: "Type Alias: ApplicationState"
description: "Generated TypeDoc API reference for Type Alias: ApplicationState."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ApplicationState

# Type Alias: ApplicationState

```ts
type ApplicationState = 
  | {
  incarnation: string;
  kind: "ready";
  schemaDigest: string;
  schemaVersion: number;
}
  | {
  code: UnavailableCode;
  kind: "unavailable";
};
```

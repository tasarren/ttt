---
title: "Type Alias: SerializedRuntimeSettings"
description: "Generated TypeDoc API reference for Type Alias: SerializedRuntimeSettings."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / SerializedRuntimeSettings

# Type Alias: SerializedRuntimeSettings

```ts
type SerializedRuntimeSettings = Omit<RuntimeSettings, "harnesses"> & object;
```

## Type Declaration

### harnesses

```ts
harnesses: object;
```

#### harnesses.declared

```ts
declared: Record<string, SerializedHarness>;
```

#### harnesses.defaultName

```ts
defaultName: string | null;
```

#### harnesses.source

```ts
source: string;
```

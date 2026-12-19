---
title: "Type Alias: ConfigSectionParser"
description: "Generated TypeDoc API reference for Type Alias: ConfigSectionParser."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ConfigSectionParser

# Type Alias: ConfigSectionParser

```ts
type ConfigSectionParser = (raw, file) => unknown;
```

Parses one top-level settings section (e.g. `"tmux"`, `"harnesses"`).
MUST return strictly JSON-serializable data so `op: "config"` can serialize it without loss.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `raw` | `unknown` |
| `file` | `string` |

## Returns

`unknown`

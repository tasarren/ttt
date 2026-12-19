---
title: "Function: projectSession()"
description: "Generated TypeDoc API reference for Function: projectSession()."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / projectSession

# Function: projectSession()

```ts
function projectSession(cwd?): Promise<string>;
```

The project session for a folder: the main checkout's folder name (worktrees share it), else the folder's own.
Characters outside `[A-Za-z0-9_-]` become `-`; `/`, `$HOME` or a name with no letter or digit gives
`dir-` and 8 hex of the path's sha256, so every folder has a stable name.
ponytail: a subfolder outside git names its own session; walk up to a marker file if that splits teams.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `cwd?` | `string` |

## Returns

`Promise`\<`string`\>

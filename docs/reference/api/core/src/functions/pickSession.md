---
title: "Function: pickSession()"
description: "Generated TypeDoc API reference for Function: pickSession()."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / pickSession

# Function: pickSession()

```ts
function pickSession(
   given, 
   pane, 
   joined
): Promise<string>;
```

R1 session order: the argument, else the `TMUX_PANE` session, else the joined chat's, else the project.
A chat joined in one session whose pane sits in another is refused without the argument.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `given` | `string` \| `undefined` |
| `pane` | \| \{ `paneId`: `string`; `session`: `string`; \} \| `undefined` |
| `joined` | `string` \| `undefined` |

## Returns

`Promise`\<`string`\>

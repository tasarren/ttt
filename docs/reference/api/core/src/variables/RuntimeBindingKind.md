---
title: "Variable: RuntimeBindingKind"
description: "Generated TypeDoc API reference for Variable: RuntimeBindingKind."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RuntimeBindingKind

# Variable: RuntimeBindingKind

```ts
const RuntimeBindingKind: object;
```

Runtime binding: one immutable row per verified live seat, beside the durable teammate. A tmux
descriptor is canonical seat JSON; a native harness descriptor is that harness's plain session ID.

## Type Declaration

### Antigravity

```ts
readonly Antigravity: "antigravity" = "antigravity";
```

Antigravity CLI (`agy`): the conversation ID it exports as `ANTIGRAVITY_CONVERSATION_ID`.

### Claude

```ts
readonly Claude: "claude" = "claude";
```

### Codex

```ts
readonly Codex: "codex" = "codex";
```

### OpenCode

```ts
readonly OpenCode: "opencode" = "opencode";
```

### Shell

```ts
readonly Shell: "shell" = "shell";
```

A plain shell's `TTT_CHAT` ID, issued by `ttt join` (DEC-146).

### Tmux

```ts
readonly Tmux: "tmux" = "tmux";
```

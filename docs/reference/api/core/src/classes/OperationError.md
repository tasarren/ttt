---
title: "Class: OperationError"
description: "Generated TypeDoc API reference for Class: OperationError."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / OperationError

# Class: OperationError

## Extends

- `Error`

## Constructors

### Constructor

```ts
new OperationError(
   code, 
   message?, 
   options?
): OperationError;
```

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `code` | [`OperationCode`](../type-aliases/OperationCode.md) | `undefined` |
| `message?` | `string` | `code` |
| `options?` | `ErrorOptions` & `object` | `undefined` |

#### Returns

`OperationError`

#### Overrides

`Error.constructor`

## Properties

### code

```ts
readonly code: OperationCode;
```

***

### detail

```ts
readonly detail: unknown;
```

Extra machine-readable cause for selected refusals (currently the stale tmux server).

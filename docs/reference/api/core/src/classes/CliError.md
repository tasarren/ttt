---
title: "Class: CliError"
description: "Generated TypeDoc API reference for Class: CliError."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / CliError

# Class: CliError

An error whose message is meant for the operator; exit code 2 means "bad usage or config".

## Extends

- `Error`

## Constructors

### Constructor

```ts
new CliError(message, exitCode?): CliError;
```

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `message` | `string` | `undefined` |
| `exitCode?` | `number` | `1` |

#### Returns

`CliError`

#### Overrides

`Error.constructor`

## Properties

### exitCode

```ts
readonly exitCode: number;
```

---
title: "Class: RecoveryOutput"
description: "Generated TypeDoc API reference for Class: RecoveryOutput."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / RecoveryOutput

# Class: RecoveryOutput

Successful output means every byte reached the writable callback, not that a human consumed it.
Any failure or stall is sticky: no later write, success report or envelope cleanup can follow it.

## Constructors

### Constructor

```ts
new RecoveryOutput(stream): RecoveryOutput;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `stream` | `Writable` |

#### Returns

`RecoveryOutput`

## Methods

### body()

```ts
body(messageId, bytes): Promise<void>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `messageId` | `string` |
| `bytes` | `Buffer` |

#### Returns

`Promise`\<`void`\>

***

### close()

```ts
close(): void;
```

Keeps the error listener after any failure or while a timed-out write is outstanding: a failed write
callback is followed by the stream's own asynchronous error event, which must not become uncaught.

#### Returns

`void`

***

### write()

```ts
write(text): Promise<void>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `text` | `string` |

#### Returns

`Promise`\<`void`\>

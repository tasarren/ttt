---
title: "Class: UnixSocketTransport"
description: "Generated TypeDoc API reference for Class: UnixSocketTransport."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / UnixSocketTransport

# Class: UnixSocketTransport

Line-delimited JSON transport over a local Unix domain socket.

## Extends

- `BaseTransport`

## Properties

### kind

```ts
readonly kind: "unix" = TransportKind.Unix;
```

#### Overrides

`BaseTransport.kind`

## Methods

### close()

```ts
close(): Promise<void>;
```

#### Returns

`Promise`\<`void`\>

#### Inherited from

`BaseTransport.close`

***

### onClose()

```ts
onClose(handler): Unsubscribe;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `handler` | (`error?`) => `void` |

#### Returns

[`Unsubscribe`](../../../events/src/type-aliases/Unsubscribe.md)

#### Inherited from

`BaseTransport.onClose`

***

### onFrame()

```ts
onFrame(handler): Unsubscribe;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `handler` | (`frame`) => `void` |

#### Returns

[`Unsubscribe`](../../../events/src/type-aliases/Unsubscribe.md)

#### Inherited from

`BaseTransport.onFrame`

***

### send()

```ts
send(frame): Promise<void>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `frame` | `string` |

#### Returns

`Promise`\<`void`\>

#### Overrides

`BaseTransport.send`

***

### connect()

```ts
static connect(options): Promise<UnixSocketTransport>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `options` | [`UnixTransportOptions`](../type-aliases/UnixTransportOptions.md) |

#### Returns

`Promise`\<`UnixSocketTransport`\>

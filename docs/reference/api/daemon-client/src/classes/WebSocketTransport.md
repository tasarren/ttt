---
title: "Class: WebSocketTransport"
description: "Generated TypeDoc API reference for Class: WebSocketTransport."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / WebSocketTransport

# Class: WebSocketTransport

Remote WebSocket (`ws://` / `wss://`) transport supporting both
`Authorization: Bearer <token>` on upgrade and first-frame `{ op: "auth", token }` fallback.

## Extends

- `BaseTransport`

## Properties

### kind

```ts
readonly kind: "ws" = TransportKind.WebSocket;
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
static connect(options): Promise<WebSocketTransport>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `options` | [`WsTransportOptions`](../type-aliases/WsTransportOptions.md) |

#### Returns

`Promise`\<`WebSocketTransport`\>

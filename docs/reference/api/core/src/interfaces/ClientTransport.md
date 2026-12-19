---
title: "Interface: ClientTransport"
description: "Generated TypeDoc API reference for Interface: ClientTransport."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ClientTransport

# Interface: ClientTransport

Low-level framed transport shared by local Unix socket and remote WebSocket clients.

## Properties

| Property | Modifier | Type |
| ------ | ------ | ------ |
| <a id="property-kind"></a> `kind` | `readonly` | [`TransportKind`](../type-aliases/TransportKind.md) |

## Methods

### close()

```ts
close(): Promise<void>;
```

#### Returns

`Promise`\<`void`\>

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

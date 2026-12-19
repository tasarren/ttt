---
title: "Interface: BindingProvider"
description: "Generated TypeDoc API reference for Interface: BindingProvider."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / BindingProvider

# Interface: BindingProvider

Unified binding capability implemented by `@ttt/harnesses` (priority 1) and `@ttt/tmux` (priority 2).

## Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="property-kind"></a> `kind` | `readonly` | `string` | - |
| <a id="property-priority"></a> `priority?` | `readonly` | `number` | Lower numbers run first when ordering providers (native harnesses = 1, tmux = 2). |

## Methods

### deliver()?

```ts
deliver?(attempt, ctx): Promise<DeliveryResult>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `attempt` | [`DeliveryAttempt`](../type-aliases/DeliveryAttempt.md) |
| `ctx` | [`DeliveryHandlerContext`](DeliveryHandlerContext.md) |

#### Returns

`Promise`\<[`DeliveryResult`](../type-aliases/DeliveryResult.md)\>

***

### describe()?

```ts
describe?(target, ctx): Promise<string | null>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `target` | `string` |
| `ctx` | [`CommandContext`](CommandContext.md) |

#### Returns

`Promise`\<`string` \| `null`\>

***

### discoverRoute()?

```ts
discoverRoute?(settings, chat): string | Promise<string | null> | null;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `settings` | [`Settings`](../type-aliases/Settings.md) |
| `chat` | `string` |

#### Returns

`string` \| `Promise`\<`string` \| `null`\> \| `null`

***

### isGone()?

```ts
isGone?(descriptor): Promise<boolean>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `descriptor` | [`SeatDescriptor`](SeatDescriptor.md) |

#### Returns

`Promise`\<`boolean`\>

***

### isScratchTarget()?

```ts
isScratchTarget?(target): boolean;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `target` | `string` |

#### Returns

`boolean`

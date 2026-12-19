---
title: "Interface: DeliveryHandlerContext"
description: "Generated TypeDoc API reference for Interface: DeliveryHandlerContext."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / DeliveryHandlerContext

# Interface: DeliveryHandlerContext

Callbacks supplied by the daemon scheduler to a module's delivery handler.

## Properties

| Property | Modifier | Type |
| ------ | ------ | ------ |
| <a id="property-signal"></a> `signal?` | `readonly` | `AbortSignal` |

## Methods

### finish()

```ts
finish(input): Promise<DeliveryResult>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `input` | \{ `accepted`: `string`[]; `read?`: `boolean`; `rest`: `"retry"` \| `"drop"`; `targetBindingId?`: `string`; \} |
| `input.accepted` | `string`[] |
| `input.read?` | `boolean` |
| `input.rest` | `"retry"` \| `"drop"` |
| `input.targetBindingId?` | `string` |

#### Returns

`Promise`\<[`DeliveryResult`](../type-aliases/DeliveryResult.md)\>

***

### recheck()

```ts
recheck(targetBindingId?): Promise<RecheckedAttempt | null>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `targetBindingId?` | `string` |

#### Returns

`Promise`\<[`RecheckedAttempt`](../type-aliases/RecheckedAttempt.md) \| `null`\>

***

### release()?

```ts
release?(kind, descriptor): Promise<DeliveryResult>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `kind` | `"tmux"` \| `"antigravity"` |
| `descriptor` | `string` |

#### Returns

`Promise`\<[`DeliveryResult`](../type-aliases/DeliveryResult.md)\>

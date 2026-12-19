---
title: "Class: EventBus\<TMap\>"
description: "Generated TypeDoc API reference for Class: EventBus\<TMap\>."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [events/src](../index.md) / EventBus

# Class: EventBus\<TMap\>

Typed in-process event bus with async-safe delivery, per-subscriber error isolation,
and `flush()` draining for short-lived CLI processes.

## Type Parameters

| Type Parameter | Default type |
| ------ | ------ |
| <a id="type-parameter-tmap"></a> `TMap` *extends* [`EventMap`](../type-aliases/EventMap.md) | [`EventMap`](../type-aliases/EventMap.md) |

## Constructors

### Constructor

```ts
new EventBus<TMap>(options?): EventBus<TMap>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `options?` | [`EventBusOptions`](../interfaces/EventBusOptions.md) |

#### Returns

`EventBus`\<`TMap`\>

## Methods

### clear()

```ts
clear(): void;
```

#### Returns

`void`

***

### emit()

```ts
emit<K>(
   type, 
   payload, 
   source?
): EventEnvelope<K, TMap[K]>;
```

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-k"></a> `K` *extends* `string` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `type` | `K` |
| `payload` | `TMap`\[`K`\] |
| `source?` | `string` |

#### Returns

[`EventEnvelope`](../interfaces/EventEnvelope.md)\<`K`, `TMap`\[`K`\]\>

***

### flush()

```ts
flush(): Promise<void>;
```

Await all in-flight async subscribers, including any follow-up emissions they trigger.

#### Returns

`Promise`\<`void`\>

***

### listenerCount()

```ts
listenerCount(type?): number;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `type?` | keyof `TMap` & `string` |

#### Returns

`number`

***

### off()

```ts
off<K>(type, handler): void;
```

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-k-1"></a> `K` *extends* `string` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `type` | `K` |
| `handler` | [`EventHandler`](../type-aliases/EventHandler.md)\<`K`, `TMap`\[`K`\]\> |

#### Returns

`void`

***

### on()

```ts
on<K>(type, handler): Unsubscribe;
```

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-k-2"></a> `K` *extends* `string` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `type` | `K` |
| `handler` | [`EventHandler`](../type-aliases/EventHandler.md)\<`K`, `TMap`\[`K`\]\> |

#### Returns

[`Unsubscribe`](../type-aliases/Unsubscribe.md)

***

### onAny()

```ts
onAny(handler): Unsubscribe;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `handler` | [`WildcardHandler`](../type-aliases/WildcardHandler.md)\<`TMap`\> |

#### Returns

[`Unsubscribe`](../type-aliases/Unsubscribe.md)

***

### once()

```ts
once<K>(type, handler): Unsubscribe;
```

#### Type Parameters

| Type Parameter |
| ------ |
| <a id="type-parameter-k-3"></a> `K` *extends* `string` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `type` | `K` |
| `handler` | [`EventHandler`](../type-aliases/EventHandler.md)\<`K`, `TMap`\[`K`\]\> |

#### Returns

[`Unsubscribe`](../type-aliases/Unsubscribe.md)

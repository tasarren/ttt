---
title: "Interface: DaemonClient"
description: "Generated TypeDoc API reference for Interface: DaemonClient."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / DaemonClient

# Interface: DaemonClient

High-level daemon client contract implemented by `@ttt/daemon-client`.

## Methods

### close()

```ts
close(): Promise<void>;
```

#### Returns

`Promise`\<`void`\>

***

### config()

```ts
config(): Promise<ConfigResponse>;
```

#### Returns

`Promise`\<[`ConfigResponse`](../type-aliases/ConfigResponse.md)\>

***

### execute()

```ts
execute(request, sink?): Promise<OperationReply>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `request` | [`RequestV1`](../type-aliases/RequestV1.md) & `object` |
| `sink?` | [`BodySink`](../type-aliases/BodySink.md) |

#### Returns

`Promise`\<[`OperationReply`](../type-aliases/OperationReply.md)\>

***

### query()

```ts
query(query, sink?): Promise<ObservedResultV1>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `query` | [`QueryV1`](../type-aliases/QueryV1.md) |
| `sink?` | [`BodySink`](../type-aliases/BodySink.md) |

#### Returns

`Promise`\<[`ObservedResultV1`](../type-aliases/ObservedResultV1.md)\>

***

### records()

```ts
records(request): Promise<unknown>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `request` | [`RecordsRequestV1`](../type-aliases/RecordsRequestV1.md) |

#### Returns

`Promise`\<`unknown`\>

***

### status()

```ts
status(): Promise<StatusResponse>;
```

#### Returns

`Promise`\<[`StatusResponse`](../type-aliases/StatusResponse.md)\>

***

### stop()

```ts
stop(instanceId): Promise<void>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `instanceId` | `string` |

#### Returns

`Promise`\<`void`\>

***

### subscribe()

```ts
subscribe(filter?, handler?): Promise<Unsubscribe>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `filter?` | [`SubscribeFilter`](SubscribeFilter.md) |
| `handler?` | (`envelope`) => `void` \| `Promise`\<`void`\> |

#### Returns

`Promise`\<[`Unsubscribe`](../../../events/src/type-aliases/Unsubscribe.md)\>

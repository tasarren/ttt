---
title: "Class: TttDaemonClient"
description: "Generated TypeDoc API reference for Class: TttDaemonClient."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / TttDaemonClient

# Class: TttDaemonClient

High-level daemon client over any `ClientTransport` (Unix domain socket or remote WebSocket).
Zero dependency on `@ttt/engine`, `@ttt/board`, `@ttt/daemon`, `@ttt/tmux`, or `@ttt/harnesses`.

## Implements

- [`DaemonClient`](../../../core/src/interfaces/DaemonClient.md)

## Constructors

### Constructor

```ts
new TttDaemonClient(transport): TttDaemonClient;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `transport` | [`ClientTransport`](../../../core/src/interfaces/ClientTransport.md) |

#### Returns

`TttDaemonClient`

## Methods

### close()

```ts
close(): Promise<void>;
```

#### Returns

`Promise`\<`void`\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`close`](../../../core/src/interfaces/DaemonClient.md#close)

***

### config()

```ts
config(): Promise<ConfigResponse>;
```

#### Returns

`Promise`\<[`ConfigResponse`](../../../core/src/type-aliases/ConfigResponse.md)\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`config`](../../../core/src/interfaces/DaemonClient.md#config)

***

### execute()

```ts
execute(request, sink?): Promise<OperationReply>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `request` | [`RequestV1`](../../../core/src/type-aliases/RequestV1.md) & `object` |
| `sink?` | [`BodySink`](../../../core/src/type-aliases/BodySink.md) |

#### Returns

`Promise`\<[`OperationReply`](../../../core/src/type-aliases/OperationReply.md)\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`execute`](../../../core/src/interfaces/DaemonClient.md#execute)

***

### lookup()

```ts
lookup(
   incarnation, 
   requestId, 
   sink?
): Promise<
  | {
  kind: "result";
  nextRequestId: string | null;
  outcome: "committed" | "replay";
  result: RetainedResultV1;
}
  | {
  kind: "missing";
}>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `incarnation` | `string` |
| `requestId` | `string` |
| `sink?` | [`BodySink`](../../../core/src/type-aliases/BodySink.md) |

#### Returns

`Promise`\<
  \| \{
  `kind`: `"result"`;
  `nextRequestId`: `string` \| `null`;
  `outcome`: `"committed"` \| `"replay"`;
  `result`: [`RetainedResultV1`](../../../core/src/type-aliases/RetainedResultV1.md);
\}
  \| \{
  `kind`: `"missing"`;
\}\>

***

### query()

```ts
query(query, sink?): Promise<ObservedResultV1>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `query` | [`QueryV1`](../../../core/src/type-aliases/QueryV1.md) |
| `sink?` | [`BodySink`](../../../core/src/type-aliases/BodySink.md) |

#### Returns

`Promise`\<[`ObservedResultV1`](../../../core/src/type-aliases/ObservedResultV1.md)\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`query`](../../../core/src/interfaces/DaemonClient.md#query)

***

### records()

```ts
records(request): Promise<unknown>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `request` | [`RecordsRequestV1`](../../../core/src/type-aliases/RecordsRequestV1.md) |

#### Returns

`Promise`\<`unknown`\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`records`](../../../core/src/interfaces/DaemonClient.md#records)

***

### status()

```ts
status(): Promise<StatusResponse>;
```

#### Returns

`Promise`\<[`StatusResponse`](../../../core/src/type-aliases/StatusResponse.md)\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`status`](../../../core/src/interfaces/DaemonClient.md#status)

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

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`stop`](../../../core/src/interfaces/DaemonClient.md#stop)

***

### subscribe()

```ts
subscribe(filter?, handler?): Promise<Unsubscribe>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `filter?` | [`SubscribeFilter`](../../../core/src/interfaces/SubscribeFilter.md) |
| `handler?` | (`envelope`) => `void` \| `Promise`\<`void`\> |

#### Returns

`Promise`\<[`Unsubscribe`](../../../events/src/type-aliases/Unsubscribe.md)\>

#### Implementation of

[`DaemonClient`](../../../core/src/interfaces/DaemonClient.md).[`subscribe`](../../../core/src/interfaces/DaemonClient.md#subscribe)

***

### watch()

```ts
watch(timeoutMs): Promise<"drain" | "timeout" | "commit">;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `timeoutMs` | `number` |

#### Returns

`Promise`\<`"drain"` \| `"timeout"` \| `"commit"`\>

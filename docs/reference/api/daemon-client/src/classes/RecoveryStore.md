---
title: "Class: RecoveryStore"
description: "Generated TypeDoc API reference for Class: RecoveryStore."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / RecoveryStore

# Class: RecoveryStore

Durable client-side request envelope store (`<home>/recovery/pending/<incarnation>/<requestId>.json`).
Zero dependency on `@ttt/board` or `@ttt/daemon`.

## Constructors

### Constructor

```ts
new RecoveryStore(home): RecoveryStore;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `home` | `string` |

#### Returns

`RecoveryStore`

## Properties

### home

```ts
readonly home: string;
```

***

### root

```ts
readonly root: string;
```

## Methods

### list()

```ts
list(limit?, after?): Promise<RecoveryPage>;
```

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `limit?` | `number` | `100` |
| `after?` | `string` | `undefined` |

#### Returns

`Promise`\<[`RecoveryPage`](../type-aliases/RecoveryPage.md)\>

***

### publish()

```ts
publish(request, registration?): Promise<SavedRequest>;
```

#### Parameters

| Parameter | Type | Default value |
| ------ | ------ | ------ |
| `request` | [`RequestV1`](../../../core/src/type-aliases/RequestV1.md) | `undefined` |
| `registration?` | \| [`RegistrationV1`](../../../core/src/type-aliases/RegistrationV1.md) \| `null` | `null` |

#### Returns

`Promise`\<[`SavedRequest`](../type-aliases/SavedRequest.md)\>

***

### read()

```ts
read(incarnation, requestId): Promise<SavedRequest>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `incarnation` | `string` |
| `requestId` | `string` |

#### Returns

`Promise`\<[`SavedRequest`](../type-aliases/SavedRequest.md)\>

***

### remove()

```ts
remove(ref): Promise<boolean>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ref` | [`RecordRef`](../type-aliases/RecordRef.md) |

#### Returns

`Promise`\<`boolean`\>

***

### open()

```ts
static open(home): Promise<RecoveryStore>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `home` | `string` |

#### Returns

`Promise`\<`RecoveryStore`\>

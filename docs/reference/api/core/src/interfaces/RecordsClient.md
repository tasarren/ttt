---
title: "Interface: RecordsClient"
description: "Generated TypeDoc API reference for Interface: RecordsClient."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RecordsClient

# Interface: RecordsClient

Saved-records client exposed on `CommandContext` so modules never import daemon or board directly.

## Methods

### layoutNames()

```ts
layoutNames(): Promise<string[]>;
```

#### Returns

`Promise`\<`string`[]\>

***

### readLayout()

```ts
readLayout(name): Promise<SavedLayout | undefined>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `string` |

#### Returns

`Promise`\<[`SavedLayout`](SavedLayout.md) \| `undefined`\>

***

### readSessionRecord()

```ts
readSessionRecord(session): Promise<SavedSessionRecord | undefined>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `session` | `string` |

#### Returns

`Promise`\<[`SavedSessionRecord`](SavedSessionRecord.md) \| `undefined`\>

***

### saveLayout()

```ts
saveLayout(
   name, 
   input, 
   force
): Promise<SavedLayout>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `name` | `string` |
| `input` | \{ `content`: `string`; `data`: `string`; `sourceSession?`: `string`; \} |
| `input.content` | `string` |
| `input.data` | `string` |
| `input.sourceSession?` | `string` |
| `force` | `boolean` |

#### Returns

`Promise`\<[`SavedLayout`](SavedLayout.md)\>

***

### saveSessionRecord()

```ts
saveSessionRecord(
   session, 
   input, 
   force
): Promise<SavedSessionRecord>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `session` | `string` |
| `input` | \{ `content`: `string`; `data`: `string`; \} |
| `input.content` | `string` |
| `input.data` | `string` |
| `force` | `boolean` |

#### Returns

`Promise`\<[`SavedSessionRecord`](SavedSessionRecord.md)\>

---
title: "Interface: ModuleHost"
description: "Generated TypeDoc API reference for Interface: ModuleHost."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ModuleHost

# Interface: ModuleHost

Registration host passed into `TttModule.register` by the daemon or CLI composition root.

## Properties

| Property | Modifier | Type |
| ------ | ------ | ------ |
| <a id="property-clibus"></a> `cliBus?` | `readonly` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`CliEventMap`](../type-aliases/CliEventMap.md)\> |
| <a id="property-daemonbus"></a> `daemonBus?` | `readonly` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`DaemonEventMap`](../type-aliases/DaemonEventMap.md)\> |

## Methods

### registerBindingProvider()

```ts
registerBindingProvider(provider): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `provider` | [`BindingProvider`](BindingProvider.md) |

#### Returns

`void`

***

### registerCallerResolver()

```ts
registerCallerResolver(resolver): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `resolver` | [`CallerResolver`](../type-aliases/CallerResolver.md) |

#### Returns

`void`

***

### registerConfigParser()

```ts
registerConfigParser(section, parser): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `section` | `string` |
| `parser` | [`ConfigSectionParser`](../type-aliases/ConfigSectionParser.md) |

#### Returns

`void`

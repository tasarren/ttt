---
title: "Class: ModuleRegistry"
description: "Generated TypeDoc API reference for Class: ModuleRegistry."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / ModuleRegistry

# Class: ModuleRegistry

Lightweight registry holding active `TttModule` instances and their capability hooks.
Never imports `@ttt/tmux` or `@ttt/harnesses`.

## Implements

- [`ModuleHost`](../interfaces/ModuleHost.md)

## Constructors

### Constructor

```ts
new ModuleRegistry(): ModuleRegistry;
```

#### Returns

`ModuleRegistry`

## Methods

### add()

```ts
add(mod): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `mod` | [`TttModule`](../interfaces/TttModule.md) |

#### Returns

`void`

***

### bindingProvider()

```ts
bindingProvider(kind): BindingProvider | undefined;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `kind` | `string` |

#### Returns

[`BindingProvider`](../interfaces/BindingProvider.md) \| `undefined`

***

### bindingProviders()

```ts
bindingProviders(): readonly BindingProvider[];
```

#### Returns

readonly [`BindingProvider`](../interfaces/BindingProvider.md)[]

***

### callerResolvers()

```ts
callerResolvers(): readonly CallerResolver[];
```

#### Returns

readonly [`CallerResolver`](../type-aliases/CallerResolver.md)[]

***

### configParser()

```ts
configParser(section): 
  | ConfigSectionParser
  | undefined;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `section` | `string` |

#### Returns

  \| [`ConfigSectionParser`](../type-aliases/ConfigSectionParser.md)
  \| `undefined`

***

### configParsers()

```ts
configParsers(): ReadonlyMap<string, ConfigSectionParser>;
```

#### Returns

`ReadonlyMap`\<`string`, [`ConfigSectionParser`](../type-aliases/ConfigSectionParser.md)\>

***

### dispose()

```ts
dispose(): Promise<void>;
```

#### Returns

`Promise`\<`void`\>

***

### isScratchTarget()

```ts
isScratchTarget(target): boolean;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `target` | `string` |

#### Returns

`boolean`

***

### modules()

```ts
modules(): readonly TttModule[];
```

#### Returns

readonly [`TttModule`](../interfaces/TttModule.md)[]

***

### registerBindingProvider()

```ts
registerBindingProvider(provider): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `provider` | [`BindingProvider`](../interfaces/BindingProvider.md) |

#### Returns

`void`

#### Implementation of

[`ModuleHost`](../interfaces/ModuleHost.md).[`registerBindingProvider`](../interfaces/ModuleHost.md#registerbindingprovider)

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

#### Implementation of

[`ModuleHost`](../interfaces/ModuleHost.md).[`registerCallerResolver`](../interfaces/ModuleHost.md#registercallerresolver)

***

### registerCliSubscribers()

```ts
registerCliSubscribers(bus, ctx): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `bus` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`CliEventMap`](../type-aliases/CliEventMap.md)\> |
| `ctx` | [`CommandContext`](../interfaces/CommandContext.md) |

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

#### Implementation of

[`ModuleHost`](../interfaces/ModuleHost.md).[`registerConfigParser`](../interfaces/ModuleHost.md#registerconfigparser)

***

### registerDaemonSubscribers()

```ts
registerDaemonSubscribers(bus, ctx): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `bus` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`DaemonEventMap`](../type-aliases/DaemonEventMap.md)\> |
| `ctx` | [`DaemonSubscriberContext`](../interfaces/DaemonSubscriberContext.md) |

#### Returns

`void`

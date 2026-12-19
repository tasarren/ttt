---
title: "Interface: TttModule"
description: "Generated TypeDoc API reference for Interface: TttModule."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / TttModule

# Interface: TttModule

Pluggable feature module contract (`@ttt/board`, `@ttt/engine`, `@ttt/tmux`, `@ttt/harnesses`, `@ttt/daemon`).
Combines EventBus pub/sub registration with the simplified capability hooks:
`bindingProviders`, `callerResolvers`, `configParsers` (plus `commands` on `CliModule` in `@ttt/cli-kit`).

## Properties

| Property | Modifier | Type |
| ------ | ------ | ------ |
| <a id="property-bindingproviders"></a> `bindingProviders?` | `readonly` | readonly [`BindingProvider`](BindingProvider.md)[] |
| <a id="property-callerresolver"></a> `callerResolver?` | `readonly` | [`CallerResolver`](../type-aliases/CallerResolver.md) |
| <a id="property-configparsers"></a> `configParsers?` | `readonly` | `Readonly`\<`Record`\<`string`, [`ConfigSectionParser`](../type-aliases/ConfigSectionParser.md)\>\> |
| <a id="property-name"></a> `name` | `readonly` | `string` |
| <a id="property-optional"></a> `optional?` | `readonly` | `boolean` |

## Methods

### dispose()?

```ts
dispose?(): void | Promise<void>;
```

#### Returns

`void` \| `Promise`\<`void`\>

***

### isEnabled()?

```ts
isEnabled?(settings, env?): boolean | Promise<boolean>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `settings` | [`RuntimeSettings`](RuntimeSettings.md) |
| `env?` | [`CallerEnv`](CallerEnv.md) |

#### Returns

`boolean` \| `Promise`\<`boolean`\>

***

### register()?

```ts
register?(host): void | Promise<void>;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `host` | [`ModuleHost`](ModuleHost.md) |

#### Returns

`void` \| `Promise`\<`void`\>

***

### registerCliSubscribers()?

```ts
registerCliSubscribers?(bus, ctx): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `bus` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`CliEventMap`](../type-aliases/CliEventMap.md)\> |
| `ctx` | [`CommandContext`](CommandContext.md) |

#### Returns

`void`

***

### registerDaemonSubscribers()?

```ts
registerDaemonSubscribers?(bus, ctx): void;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `bus` | [`EventBus`](../../../events/src/classes/EventBus.md)\<[`DaemonEventMap`](../type-aliases/DaemonEventMap.md)\> |
| `ctx` | [`DaemonSubscriberContext`](DaemonSubscriberContext.md) |

#### Returns

`void`

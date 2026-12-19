---
title: "Interface: CallerEnv"
description: "Generated TypeDoc API reference for Interface: CallerEnv."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / CallerEnv

# Interface: CallerEnv

Caller-local process environment; never read from disk and never returned by daemon control.

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-antigravityserver"></a> `antigravityServer` | \| \{ `address`: `string`; `token`: `string`; \} \| `null` |
| <a id="property-chats"></a> `chats` | `object`[] |
| <a id="property-currentpane"></a> `currentPane` | `string` \| `undefined` |
| <a id="property-home"></a> `home` | `string` |
| <a id="property-path"></a> `path` | `string` \| `undefined` |
| <a id="property-remotetoken"></a> `remoteToken?` | `string` |
| <a id="property-remoteurl"></a> `remoteUrl?` | `string` |
| <a id="property-routehomes"></a> `routeHomes` | `object` |
| `routeHomes.antigravityHome` | `string` |
| `routeHomes.codexHome` | `string` |
| `routeHomes.opencodeState` | `string` |

---
title: "Type Alias: WsTransportOptions"
description: "Generated TypeDoc API reference for Type Alias: WsTransportOptions."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [daemon-client/src](../index.md) / WsTransportOptions

# Type Alias: WsTransportOptions

```ts
type WsTransportOptions = object;
```

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-authmode"></a> `authMode?` | [`WsAuthMode`](WsAuthMode.md) | `"header"` sends `Authorization: Bearer <token>` on upgrade (default); `"frame"` sends an auth first-frame. |
| <a id="property-kind"></a> `kind` | `"ws"` | - |
| <a id="property-rejectunauthorized"></a> `rejectUnauthorized?` | `boolean` | - |
| <a id="property-timeoutms"></a> `timeoutMs?` | `number` | - |
| <a id="property-token"></a> `token?` | `string` | - |
| <a id="property-url"></a> `url` | `string` | - |

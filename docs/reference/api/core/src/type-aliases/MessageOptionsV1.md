---
title: "Type Alias: MessageOptionsV1"
description: "Generated TypeDoc API reference for Type Alias: MessageOptionsV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / MessageOptionsV1

# Type Alias: MessageOptionsV1

```ts
type MessageOptionsV1 = object;
```

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-actor"></a> `actor` | [`ActorRef`](ActorRef.md) |
| <a id="property-audit"></a> `audit` | [`AuditV1`](AuditV1.md) |
| <a id="property-body"></a> `body` | `string` |
| <a id="property-priority"></a> `priority` | [`MessagePriority`](MessagePriority.md) |
| <a id="property-replacekey"></a> `replaceKey` | `string` \| `null` |
| <a id="property-replyexpected"></a> `replyExpected` | `boolean` |
| <a id="property-targets"></a> `targets` | [`ActorRef`](ActorRef.md)[] |
| <a id="property-ttlseconds"></a> `ttlSeconds` | `number` \| `null` |
| <a id="property-wait"></a> `wait?` | [`SendWaitV1`](SendWaitV1.md) |

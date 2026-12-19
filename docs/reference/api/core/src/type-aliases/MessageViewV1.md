---
title: "Type Alias: MessageViewV1"
description: "Generated TypeDoc API reference for Type Alias: MessageViewV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / MessageViewV1

# Type Alias: MessageViewV1

```ts
type MessageViewV1 = object;
```

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-body"></a> `body` | [`BodyV1`](BodyV1.md) | - |
| <a id="property-creatorsessionid"></a> `creatorSessionId` | `string` \| `null` | - |
| <a id="property-expiresat"></a> `expiresAt` | `string` \| `null` | - |
| <a id="property-inreplyto"></a> `inReplyTo` | `string` \| `null` | - |
| <a id="property-kind"></a> `kind` | [`MessageKind`](MessageKind.md) | - |
| <a id="property-messageid"></a> `messageId` | `string` | - |
| <a id="property-priority"></a> `priority` | [`MessagePriority`](MessagePriority.md) | - |
| <a id="property-recipients"></a> `recipients` | [`IdentityViewV1`](IdentityViewV1.md)[] | - |
| <a id="property-ref"></a> `ref?` | `string` \| `null` | v0.2.4 short IDs (`T20261217-4.3`, `T20261217-4`) and the thread name; absent in results retained before. |
| <a id="property-replacekey"></a> `replaceKey` | `string` \| `null` | - |
| <a id="property-replyexpected"></a> `replyExpected` | `boolean` | - |
| <a id="property-sender"></a> `sender` | [`IdentityViewV1`](IdentityViewV1.md) | - |
| <a id="property-subject"></a> `subject` | `string` \| `null` | - |
| <a id="property-threadid"></a> `threadId` | `string` | - |
| <a id="property-threadname"></a> `threadName?` | `string` \| `null` | - |
| <a id="property-threadref"></a> `threadRef?` | `string` \| `null` | - |
| <a id="property-timestamp"></a> `timestamp` | `string` | - |

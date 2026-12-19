---
title: "Type Alias: DaemonEventMap"
description: "Generated TypeDoc API reference for Type Alias: DaemonEventMap."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / DaemonEventMap

# Type Alias: DaemonEventMap

```ts
type DaemonEventMap = object;
```

Events emitted on the daemon's in-process bus and published over the daemon `subscribe` stream.
Every payload is domain-pure and strictly JSON-serializable (no secrets, routes, or tmux/pane leaks).

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-daemonbindingreleased"></a> `daemon.binding.released` | `object` |
| `daemon.binding.released.kind` | `string` |
| `daemon.binding.released.reason` | `string` |
| `daemon.binding.released.teammate` | `string` |
| `daemon.binding.released.teammateId` | `string` |
| <a id="property-daemondeliveryattempted"></a> `daemon.delivery.attempted` | `object` |
| `daemon.delivery.attempted.bindingId` | `string` |
| `daemon.delivery.attempted.channel` | [`DeliveryChannel`](DeliveryChannel.md) |
| `daemon.delivery.attempted.mode` | [`DeliveryMode`](DeliveryMode.md) |
| `daemon.delivery.attempted.recipientId` | `string` |
| `daemon.delivery.attempted.token` | `string` |
| <a id="property-daemondeliverycompleted"></a> `daemon.delivery.completed` | `object` |
| `daemon.delivery.completed.accepted` | `string`[] |
| `daemon.delivery.completed.bindingId` | `string` |
| `daemon.delivery.completed.channel` | [`DeliveryChannel`](DeliveryChannel.md) |
| `daemon.delivery.completed.dropped` | `number` |
| `daemon.delivery.completed.recipientId` | `string` |
| `daemon.delivery.completed.retried` | `number` |
| `daemon.delivery.completed.token` | `string` |
| <a id="property-daemonmailacked"></a> `daemon.mail.acked` | `object` |
| `daemon.mail.acked.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.mail.acked.messageIds` | `string`[] |
| `daemon.mail.acked.note` | `string` \| `null` |
| <a id="property-daemonmailcancelled"></a> `daemon.mail.cancelled` | `object` |
| `daemon.mail.cancelled.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.mail.cancelled.messageIds` | `string`[] |
| <a id="property-daemonmailread"></a> `daemon.mail.read` | `object` |
| `daemon.mail.read.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.mail.read.messageIds` | `string`[] |
| <a id="property-daemonmailsent"></a> `daemon.mail.sent` | `object` |
| `daemon.mail.sent.message` | [`MessageViewV1`](MessageViewV1.md) |
| `daemon.mail.sent.op` | `"send"` \| `"reply"` \| `"broadcast"` |
| `daemon.mail.sent.receipts` | [`ReceiptViewV1`](ReceiptViewV1.md)[] |
| `daemon.mail.sent.requestId` | `string` |
| <a id="property-daemonsessioncreated"></a> `daemon.session.created` | `object` |
| `daemon.session.created.actor?` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.session.created.session` | [`SessionViewV1`](SessionViewV1.md) |
| <a id="property-daemonsessionrenamed"></a> `daemon.session.renamed` | `object` |
| `daemon.session.renamed.previousName` | `string` |
| `daemon.session.renamed.session` | [`SessionViewV1`](SessionViewV1.md) |
| <a id="property-daemonstarted"></a> `daemon.started` | `object` |
| `daemon.started.configRevision` | `string` |
| `daemon.started.home` | `string` |
| `daemon.started.incarnation` | `string` |
| `daemon.started.instanceId` | `string` |
| <a id="property-daemonstopping"></a> `daemon.stopping` | `object` |
| `daemon.stopping.home` | `string` |
| `daemon.stopping.instanceId` | `string` |
| <a id="property-daemonteammatejoined"></a> `daemon.teammate.joined` | `object` |
| `daemon.teammate.joined.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.teammate.joined.bindingId` | `string` |
| `daemon.teammate.joined.kind` | `string` |
| `daemon.teammate.joined.replaced?` | `boolean` |
| <a id="property-daemonteammateleft"></a> `daemon.teammate.left` | `object` |
| `daemon.teammate.left.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.teammate.left.handoffPresent` | `boolean` |
| <a id="property-daemonteammaterenamed"></a> `daemon.teammate.renamed` | `object` |
| `daemon.teammate.renamed.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.teammate.renamed.previousName` | `string` |
| <a id="property-daemonthreadupdated"></a> `daemon.thread.updated` | `object` |
| `daemon.thread.updated.action` | [`ThreadAction`](ThreadAction.md) |
| `daemon.thread.updated.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `daemon.thread.updated.thread` | [`ThreadSummaryV1`](ThreadSummaryV1.md) |
| `daemon.thread.updated.threadId` | `string` |

---
title: "Type Alias: CliEventMap"
description: "Generated TypeDoc API reference for Type Alias: CliEventMap."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / CliEventMap

# Type Alias: CliEventMap

```ts
type CliEventMap = object;
```

Events emitted on the CLI's in-process bus and awaited on `flush()` before process exit.
Every payload is domain-pure (zero `paneId`, `panes`, `windowName`, `tmux`, or harness fields).

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-clichatjoined"></a> `cli.chat.joined` | `object` |
| `cli.chat.joined.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `cli.chat.joined.bindingId` | `string` |
| `cli.chat.joined.changed` | `boolean` |
| `cli.chat.joined.chat` | `string` |
| `cli.chat.joined.kind` | `string` |
| `cli.chat.joined.replace` | `boolean` |
| `cli.chat.joined.replacedBindings` | readonly [`BindingRef`](../interfaces/BindingRef.md)[] |
| `cli.chat.joined.route` | `string` \| `null` |
| <a id="property-clichattitled"></a> `cli.chat.titled` | `object` |
| `cli.chat.titled.kind` | `string` |
| `cli.chat.titled.teammate` | `string` |
| `cli.chat.titled.title` | `string` \| `undefined` |
| <a id="property-clicommandfinished"></a> `cli.command.finished` | `object` |
| `cli.command.finished.command` | `string` |
| `cli.command.finished.directory?` | [`DirectoryDataV1`](DirectoryDataV1.md) |
| `cli.command.finished.mutating` | `boolean` |
| `cli.command.finished.session` | `string` |
| <a id="property-clisessionrenamed"></a> `cli.session.renamed` | `object` |
| `cli.session.renamed.bindings` | readonly [`SessionBindingRef`](../interfaces/SessionBindingRef.md)[] |
| `cli.session.renamed.previousName` | `string` |
| `cli.session.renamed.session` | [`SessionViewV1`](SessionViewV1.md) |
| <a id="property-cliteammateleft"></a> `cli.teammate.left` | `object` |
| `cli.teammate.left.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `cli.teammate.left.handoff` | `string` \| `null` |
| `cli.teammate.left.releasedBindings` | readonly [`BindingRef`](../interfaces/BindingRef.md)[] |
| <a id="property-cliteammaterenamed"></a> `cli.teammate.renamed` | `object` |
| `cli.teammate.renamed.actor` | [`IdentityViewV1`](IdentityViewV1.md) |
| `cli.teammate.renamed.previousName` | `string` |

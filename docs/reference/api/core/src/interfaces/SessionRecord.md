---
title: "Interface: SessionRecord"
description: "Generated TypeDoc API reference for Interface: SessionRecord."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / SessionRecord

# Interface: SessionRecord

What `ttt session create --tmux` or `ttt tmux restore` wrote for a session; read back by `doctor` and as `save` defaults.

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-createdat"></a> `createdAt` | `string` | - |
| <a id="property-hookbin"></a> `hookBin` | `string` | Absolute path to the ttt executable the normalize hook calls; `doctor` verifies it exists. |
| <a id="property-layout"></a> `layout?` | `string` | Layout the session was created from, when any. |
| <a id="property-profile"></a> `profile` | `string` | - |
| <a id="property-session"></a> `session` | `string` | - |
| <a id="property-version"></a> `version` | `1` | - |

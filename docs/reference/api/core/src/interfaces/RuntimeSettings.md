---
title: "Interface: RuntimeSettings"
description: "Generated TypeDoc API reference for Interface: RuntimeSettings."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RuntimeSettings

# Interface: RuntimeSettings

Daemon-owned runtime settings loaded once at startup from `config.jsonc` or `config.json`.

## Properties

| Property | Type |
| ------ | ------ |
| <a id="property-capture"></a> `capture` | `object` |
| `capture.lines` | `number` |
| `capture.maxLines` | `number` |
| <a id="property-harnesses"></a> `harnesses` | [`HarnessSettings`](HarnessSettings.md) |
| <a id="property-readmax"></a> `readMax` | `number` |
| <a id="property-remote"></a> `remote?` | [`RemoteSettings`](RemoteSettings.md) |
| <a id="property-staleminutes"></a> `staleMinutes` | `number` |
| <a id="property-tmux"></a> `tmux` | [`TmuxTimingOptions`](TmuxTimingOptions.md) & `object` |
| <a id="property-wait"></a> `wait` | `object` |
| `wait.maxIdle` | `number` |
| `wait.maxSeconds` | `number` |
| `wait.seconds` | `number` |
| <a id="property-wake"></a> `wake` | `object` |
| `wake.enabled` | `boolean` |
| `wake.warnSeconds` | `number` |

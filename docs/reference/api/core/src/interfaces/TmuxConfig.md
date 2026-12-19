---
title: "Interface: TmuxConfig"
description: "Generated TypeDoc API reference for Interface: TmuxConfig."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / TmuxConfig

# Interface: TmuxConfig

Raw `tmux` section in `config.jsonc` / `config.json` before `"auto"` is resolved against `PATH`.

## Extends

- `Partial`\<[`TmuxTimingOptions`](TmuxTimingOptions.md)\>

## Properties

| Property | Type | Inherited from |
| ------ | ------ | ------ |
| <a id="property-badges"></a> `badges?` | `boolean` | - |
| <a id="property-enabled"></a> `enabled?` | [`TmuxEnabledMode`](../type-aliases/TmuxEnabledMode.md) | - |
| <a id="property-enterpresses"></a> `enterPresses?` | `number` | [`TmuxTimingOptions`](TmuxTimingOptions.md).[`enterPresses`](TmuxTimingOptions.md#property-enterpresses) |
| <a id="property-inputsettlems"></a> `inputSettleMs?` | `number` | [`TmuxTimingOptions`](TmuxTimingOptions.md).[`inputSettleMs`](TmuxTimingOptions.md#property-inputsettlems) |
| <a id="property-postpastems"></a> `postPasteMs?` | `number` | [`TmuxTimingOptions`](TmuxTimingOptions.md).[`postPasteMs`](TmuxTimingOptions.md#property-postpastems) |
| <a id="property-postsendms"></a> `postSendMs?` | `number` | [`TmuxTimingOptions`](TmuxTimingOptions.md).[`postSendMs`](TmuxTimingOptions.md#property-postsendms) |

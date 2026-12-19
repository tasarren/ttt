---
title: "events/src"
description: "Generated TypeDoc API reference for events/src."
---
[**ttt Public API**](../../index.md)

***

[ttt Public API](../../index.md) / events/src

# events/src

## Classes

| Class | Description |
| ------ | ------ |
| [EventBus](classes/EventBus.md) | Typed in-process event bus with async-safe delivery, per-subscriber error isolation, and `flush()` draining for short-lived CLI processes. |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [EventBusOptions](interfaces/EventBusOptions.md) | - |
| [EventEnvelope](interfaces/EventEnvelope.md) | JSON-serializable envelope emitted by `EventBus` and streamed over daemon `subscribe`. |

## Type Aliases

| Type Alias | Description |
| ------ | ------ |
| [AnyEventEnvelope](type-aliases/AnyEventEnvelope.md) | Union of all typed envelopes for a given event map. |
| [EventErrorHandler](type-aliases/EventErrorHandler.md) | - |
| [EventHandler](type-aliases/EventHandler.md) | - |
| [EventMap](type-aliases/EventMap.md) | Base constraint for a typed event map: event name -> JSON-serializable payload. |
| [EventSource](type-aliases/EventSource.md) | - |
| [Unsubscribe](type-aliases/Unsubscribe.md) | - |
| [WildcardHandler](type-aliases/WildcardHandler.md) | - |

## Variables

| Variable | Description |
| ------ | ------ |
| [EventSource](variables/EventSource.md) | - |

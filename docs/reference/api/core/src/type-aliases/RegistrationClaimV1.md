---
title: "Type Alias: RegistrationClaimV1"
description: "Generated TypeDoc API reference for Type Alias: RegistrationClaimV1."
---
[**ttt Public API**](../../../index.md)

***

[ttt Public API](../../../index.md) / [core/src](../index.md) / RegistrationClaimV1

# Type Alias: RegistrationClaimV1

```ts
type RegistrationClaimV1 = object;
```

A first-call registration intent: requested names plus the exact evidence that selected this seat.

## Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="property-absence"></a> `absence?` | [`TmuxServerEvidenceV1`](TmuxServerEvidenceV1.md) | - |
| <a id="property-evidence"></a> `evidence` | [`TmuxEvidenceV1`](TmuxEvidenceV1.md) | - |
| <a id="property-live"></a> `live?` | `string`[] | Every pane ID the client observed on the evidence's server generation; releases bindings to closed panes. |
| <a id="property-session"></a> `session` | `string` | - |
| <a id="property-teammate"></a> `teammate` | `string` | - |

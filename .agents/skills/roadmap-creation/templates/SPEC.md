---
status: draft
# Milestone SPEC.md only: the milestone card.
title: "<milestone name>"
outcome: "<one sentence result>"
depends_on: []
---

# <Release or milestone> specification

## Goal and non-goals

<What this specification makes true, and what it does not cover.>

## Requirements

| ID | Requirement | Status |
| --- | --- | --- |
| REQ-01 | <required behavior, testable> | proposed |

## Workflows

## WFL-01 — <workflow name>

Status: proposed

<Actors, entry conditions, steps, state changes, outputs, failure and recovery.>

```mermaid
sequenceDiagram
  actor User
  participant System
  User->>System: <action>
  System-->>User: <result>
```

## Interfaces and limits

<Inputs, outputs, types and their owner, defaults, validation, limits and error categories.>

## State and failure

<Durable writes, ownership, concurrency, cancellation, timeouts, failure and recovery.>

## Acceptance

<Links to the ACC cases that prove each requirement.>

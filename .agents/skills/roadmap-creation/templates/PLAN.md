---
status: draft
---

# <Release or plan> plan

<Date and source of the owner request that started planning. Name the draft or brainstorm this plan
follows.>

## Result and exclusions

<The selected result. What is excluded or deferred, with the reason and owner.>

## Requirement map

| Requirement | Specification | Task | Acceptance |
| --- | --- | --- | --- |
| REQ-01 | [SPEC](SPEC.md#req-01) | TASK-01 | ACC-01 |

## Milestones

<Write "None" when the release has no milestones. Then its tasks live in TASKS.md.>

| Milestone | Result | Depends on |
| --- | --- | --- |
| M01 | <result> | <IDs> |

## Sequence

```mermaid
flowchart LR
  T01[TASK-01] --> T02[TASK-02]
```

## Risks and gates

| ID | Risk | Status | Mitigation |
| --- | --- | --- | --- |
| RISK-01 | <risk> | proposed | <mitigation> |

| ID | Gate | Status |
| --- | --- | --- |
| GATE-01 | <condition that blocks the release> | proposed |

## Verification

<Existing checks, missing regression checks, resources, time limits and cleanup.>

## Next gate

<The owner request that this plan waits for. Example: "Owner approval of this plan before TASK-01.">

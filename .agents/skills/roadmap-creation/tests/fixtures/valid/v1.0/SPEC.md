---
status: approved
---

# v1.0 specification

## Requirements

| ID | Requirement | Status |
| --- | --- | --- |
| REQ-01 | The tool stores a widget and lists it after a restart | approved |

## WFL-01 — Store a widget

Status: approved

```mermaid
sequenceDiagram
  actor User
  User->>Tool: add widget
  Tool-->>User: stored
```

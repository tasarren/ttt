---
status: approved
---

# Example roadmap

## Release sequence

| Release | Outcome |
| --- | --- |
| [v1.0](v1.0/STATUS.md) | The core works |
| [v1.1](v1.1/STATUS.md) | The core has a web view |

```mermaid
flowchart LR
  A["v1.0 Core"] --> B["v1.1 Web"]
```

## Rules across releases

- Each release keeps REQ-01 working. See the [glossary](GLOSSARY.md#widget).
- HIER-01 shows the folder hierarchy.

## HIER-01 — Folder hierarchy

Status: approved

```mermaid
flowchart TB
  root --> release --> milestone
```

> [!IMPORTANT]
> The owner must choose the v1.1 storage format.

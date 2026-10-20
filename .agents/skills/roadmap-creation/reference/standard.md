# Roadmap standard, version 1

This file defines the structure that `check` enforces. A rule here and the code in `scripts/` must agree.
The worked example at the end is the test fixture `tests/fixtures/valid/`.

## Levels and folders

A plans root has four levels. Each level is optional from the top.

```text
plans/                          level 1: roadmap root
├── AGENTS.md                   project rules for plan authors (from templates/AGENTS.md)
├── STATUS.md                   site settings + roadmap card + live state
├── GLOSSARY.md                 terms and "Do not use" words
├── ROADMAP.md                  release list, order, rules across releases
├── history/2026-10.md          old STATUS states (type: history)
├── v1.0/                       level 2: release folder
│   ├── STATUS.md               release card + live state
│   ├── PLAN.md, SPEC.md, DECISIONS.md, ACCEPTANCE.md, READINESS.md
│   └── milestones/M01-core/    level 3: milestone folder
│       ├── SPEC.md             milestone card + behavior
│       └── TASKS.md            level 4: TASK rows
└── notes/                      standalone plan (any other name with a STATUS.md)
```

| Folder | Recognized when | ID |
| --- | --- | --- |
| Roadmap root | The folder passed to the commands | none |
| Release | Direct child of the root, named `v<digits>(.<digits>)*`, for example `v1.0` or `v0.2.1` | Folder name |
| Standalone plan | Direct child of the root with any other name and a `STATUS.md` | Folder name |
| Milestone | Inside `<release or plan>/milestones/`, named `M<2+ digits>-<topic>`, for example `M04-base-web` | `M04` |

A single plan without a roadmap is a root folder with `STATUS.md` and `PLAN.md`. Other folders, such as
`research/` or `history/`, belong to the folder that contains them.

## Stages

Nobody writes the stage. The viewer derives it from files, task status and acceptance status. A folder
moves to a new stage only after the owner requests it. The agent records that request as a `DEC`.

| Level | Chain |
| --- | --- |
| Roadmap | brainstorm → draft → planning (`ROADMAP.md`) → decomposition (release folders) |
| Release or plan | brainstorm → draft → planning (`PLAN.md`) → decomposition (milestones) or tasks → implementing → accepted |
| Milestone | planning (`SPEC.md`) → tasks → implementing → accepted |

The viewer tests these conditions in order. The first true condition gives the stage:

1. **accepted**
   - Roadmap: every release is accepted.
   - Release or plan: at least one `ACC` exists, every `ACC` is `done`, and `READINESS.md` contains
     `Verdict: accepted`.
   - Milestone: every task is `done`.
2. **implementing**: at least one `TASK` is `in-progress` or `done`.
3. **tasks**: at least one `TASK` exists.
4. **decomposition**: a release or milestone child folder exists.
5. **planning**: `ROADMAP.md` or `PLAN.md` (root), `PLAN.md` (release or plan) or `SPEC.md` (milestone).
6. **draft**: `DRAFT.md` exists.
7. **brainstorm**: `BRAINSTORM.md` exists.

Counts include child folders, except standalone plans. A release with milestones has no `TASKS.md`. A
roadmap root with releases has no `TASKS.md`.

## Core files

Core files have fixed names. Create each one only when its stage starts. Never create an empty file.

| File | Created | Owns |
| --- | --- | --- |
| `AGENTS.md` | Root, first | Project rules for plan authors; `roadmap_standard` frontmatter |
| `STATUS.md` | With each root, release or plan folder | Card in frontmatter; live state in the body, at most 150 lines |
| `BRAINSTORM.md` | brainstorm | Question ledger (`QST`), answers (`DEC`), diagrams for review |
| `DRAFT.md` | draft | Discussion, current behavior, options, research index |
| `ROADMAP.md` | Root planning | Release table, sequence, rules across releases |
| `GLOSSARY.md` | Root, first time a term needs fixing | Term, Meaning, Do not use |
| `PLAN.md` | Release planning | Chosen design, requirement map, milestone list, gates |
| `SPEC.md` | Release planning; milestone creation | Requirements (`REQ`), workflows (`WFL`), interfaces |
| `DECISIONS.md` | Release planning | Decisions (`DEC`) and questions (`QST`) |
| `TASKS.md` | Tasks stage, in a milestone or a release without milestones | `TASK` sections |
| `ACCEPTANCE.md` | Release planning | Acceptance cases (`ACC`) |
| `READINESS.md` | Release planning | Review verdict and blockers |

There is no `README.md`. The viewer generates the home page and navigation.

Any other page needs `type:` in frontmatter, from this list: `architecture`, `protocol`, `research`,
`contract`, `inventory`, `review`, `history`, `proposal`, `vision`, `workflows`.

## Frontmatter

Every page may have:

```yaml
---
title: Daemon ownership   # optional; default is the first H1
status: proposed          # required on core files except AGENTS.md and GLOSSARY.md
type: research            # required on non-core pages only
superseded_by: DEC-07     # required when status is superseded; an ID or a relative page path
preserved: true           # optional; a dated record whose wording stays unchanged
---
```

Mark a page `preserved: true` when it records dated evidence, an original requirement text or user
quotes. `check` does not apply glossary rules to it, and it keeps its old IDs. Pages with `type: history`
are treated the same way. Links on preserved pages are still checked.

The folder card is in `STATUS.md`, or in `SPEC.md` for a milestone:

```yaml
---
status: in-progress
title: Daemon ownership
outcome: One managed daemon runs current messaging reliably
depends_on: [v0.2.0]      # release or milestone IDs; no cycles
---
```

The root `STATUS.md` also holds site settings:

```yaml
project: TTT                         # header name; default is the git repository folder name
prefixes:                            # project ID prefixes, 2 to 5 capital letters
  HIER: Hierarchy diagram
theme: ../docs/roadmap-theme.css     # optional Tailwind theme file, relative to the plans root
```

A milestone status is not written. The viewer derives it from the milestone's tasks: all done is `done`,
a `[!CAUTION]` callout is `blocked`, a started task is `in-progress`, otherwise `approved`.

There is no `updated` field. The viewer reads the date from git, or from the file time outside git.

## Status

| Status | Meaning |
| --- | --- |
| `draft` | Being written. Not ready for review. |
| `proposed` | Ready for review. Not approved. |
| `approved` | Accepted by the owner. Work may start. For a question: answered. |
| `in-progress` | Work has started. |
| `blocked` | Cannot continue. The page or ID states the blocker. |
| `done` | Complete with evidence. For an acceptance case: passed. |
| `superseded` | Replaced. Names the replacement. |
| `rejected` | Considered and declined. The reason stays. For a question: withdrawn. |

## IDs

| Code | Meaning | Usual home | Allowed status |
| --- | --- | --- | --- |
| `REQ` | Requirement | `SPEC.md` | draft, proposed, approved, superseded, rejected |
| `DEC` | Decision | `DECISIONS.md`, `BRAINSTORM.md` | draft, proposed, approved, superseded, rejected |
| `QST` | Open question | `DECISIONS.md`, `BRAINSTORM.md`, `DRAFT.md` | draft, proposed, approved, superseded, rejected |
| `WFL` | Workflow | `SPEC.md`, a `workflows` page | draft, proposed, approved, superseded |
| `FND` | Finding | A `research` page, `DRAFT.md` | draft, proposed, approved, superseded |
| `RISK` | Risk | `PLAN.md` | draft, proposed, approved, superseded |
| `GATE` | Gate that blocks a release | `PLAN.md` | all except rejected |
| `TASK` | Task | `TASKS.md` | all except rejected |
| `ACC` | Acceptance case | `ACCEPTANCE.md` | draft, proposed, approved, blocked, done |
| `M` | Milestone | Its folder name | derived |
| project | Declared in root `STATUS.md` `prefixes:` | Any page | draft, proposed, approved, superseded |

Rules:

1. Format: code, hyphen, at least 2 digits: `DEC-04`, `TASK-118`. Milestones: `M04`, without a hyphen.
2. One counter per code across the whole project. Numbers never restart per release and are never reused.
3. An ID keeps its number when its item moves to another release.
4. Each ID has exactly one definition:
   - A heading that starts with the ID: `## TASK-03 — Create the widget table`.
   - A table row whose first cell is only the ID: `| DEC-02 | Store widgets in SQLite | approved |`.
5. Every other mention is a reference. The viewer links it to the definition and shows a tooltip with its type, title, status, defining page and old ID on hover or keyboard focus.
6. These are never IDs: text in code spans, code blocks and block quotes, and the text of a link.
7. A heading definition reads fields from the paragraph or bullet list directly below it:
   `Status: done`, `Old ID: D01`, `Superseded by: DEC-09`.
8. A table definition reads the columns `Status`, `Old ID` and `Superseded by` when the header has them.
9. The ID index page lists every ID with its type, title, status, old ID, defining page and references.

## Glossary

`GLOSSARY.md` has one table with the columns Term, Meaning and Do not use. Separate words in "Do not use"
with commas. Write `—` when a term has none.

- The viewer links the first use of each term on a page to its definition, with a tooltip that shows the meaning on hover or keyboard focus.
- `check` fails when a page uses a "Do not use" word in prose.
- Code spans, code blocks and block quotes are not checked. Keep quotations and historical evidence in
  block quotes. Whole pages with `preserved: true` or `type: history` are not checked.
- A word inside a longer term does not count. If "harness chat" is a term, "chat" in "harness chat" passes.
- List only true synonyms under "Do not use". A word with a different meaning needs its own term row.

## Callouts

Use GitHub callouts. They render on GitHub and in the viewer.

```markdown
> [!NOTE]       background a reader may need
> [!TIP]        a better way to do something
> [!IMPORTANT]  a decision the owner must make (appears on Open items)
> [!WARNING]    a risk to the reader's work
> [!CAUTION]    a blocker (appears on Open items; blocks a milestone)
```

## Diagrams

Write Mermaid in fenced `mermaid` blocks. The viewer renders them in the browser and `check` fails on any
Mermaid error. Rules for content are in [writing.md](writing.md#diagrams).

## Check rules

| Rule | Fails when |
| --- | --- |
| `link` | A relative link or `#fragment` has no target, or a link leaves the plans root |
| `frontmatter` | YAML is invalid, a core file has no status, or a setting has the wrong form |
| `page-type` | A page has neither a core file name nor a valid `type` |
| `status` | A status word is unknown, or the ID code does not allow it |
| `superseded` | A superseded page or ID does not name a defined replacement |
| `id-format` | A definition position has an undeclared code or fewer than 2 digits |
| `id-duplicate` | Two definitions use the same ID |
| `id-undefined` | A reference names an ID without a definition |
| `glossary` | A "Do not use" word appears in prose |
| `status-size` | A `STATUS.md` has more than 150 lines |
| `stage` | A folder has no stage file or no `STATUS.md`, or `TASKS.md` sits beside milestones or releases |
| `depends-on` | `depends_on` names a missing folder or forms a cycle |
| `agents-rules` | Root `AGENTS.md` is missing or has another `roadmap_standard` |
| `mermaid` | A diagram does not render (browser pass) |
| `browser` | A page has a script error or a failed request (browser pass) |

## Worked example

The fixture `tests/fixtures/valid/` is a complete small roadmap. It passes every rule. Read it for a
working example of each file:

- Root: `AGENTS.md`, `STATUS.md` (with `project` and `prefixes`), `ROADMAP.md`, `GLOSSARY.md`,
  `history/2026-10.md`.
- `v1.0/`: release in implementation with `PLAN.md`, `SPEC.md`, `DECISIONS.md` (a superseded decision),
  `ACCEPTANCE.md` and milestone `M01-core/` with two tasks.
- `v1.1/`: release in draft that depends on `v1.0` and has a blocker callout.

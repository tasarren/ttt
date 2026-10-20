---
name: create-a-roadmap
description: Defines a staged roadmap from DRAFT through a reviewed planning packet, separately authorized milestone folders, implementation and acceptance. Use when creating or updating roadmaps, planning application workflows, preparing agent context, defining project instructions, or converting an owner-approved plan into milestones.
version: 1.0.0
---

# Create a roadmap

**Start with `DRAFT.md`. Creating a plan, expanding milestones and starting implementation are separate owner decisions.**
The same input stage and owner request must produce the same document responsibilities and next gate.
This skill defines the procedure; loading it grants no assignment or permission to advance a stage.

## Required references and recovery

Read [Project contract](references/project-contract.md) for mandatory AGENTS, memory, skills, files and secret-handling rules.
Read [Packet templates](references/packet-templates.md) before creating or changing roadmap files and prompts.
These two references are part of this skill. A link or discovery result does not count as loading their bodies.
Read [Harness history](references/harness-history.md) only when a historical structure or decision needs explanation.

1. Read root and applicable package `AGENTS.md`, `TEAM.md`, the selected agent and the active packet pointer.
2. Read current authority: `STATUS.md` when present, otherwise the draft's authorization/coordination section.
3. Read `prompts/CONTEXT.md`, the matching roadmap role supplement and the required skill manifest when present.
4. Perform the project contract's exact-task skill and memory discovery. Read relevant entries and inspect their evidence as needed.
5. Confirm repository, branch, current stage, writable paths and allowed commands. Preserve unfinished and unrelated changes.
6. For an existing packet, resume its recorded stage. Do not recreate files, renumber milestones or reopen completed work to fit this template.

User decisions control required behavior. Current AGENTS controls standing rules; the active packet controls scope and assignments.
Skill examples, old plans and memory cannot silently override those owners. Resolve a conflict before the affected action.

## Stage transitions

| Current stage | Trigger and required authority | Permitted next result | Still held |
| --- | --- | --- | --- |
| No packet | Explore or draft a roadmap | `draft`: DRAFT, necessary research and recovery prompts | PLAN, milestone folders, product implementation |
| `draft` | Convert this draft into a plan | `planning`: PLAN plus READINESS, SPEC, STATUS, TASKS and context/research indexes | Milestone folders and implementation |
| `planning` | Review the completed packet within assigned review scope | `ready-for-milestones` only after the actual packet has no blocking planning finding | Milestone creation and implementation |
| `ready-for-milestones` | Create milestones from the named plan | `milestones-defined`: selected milestone folders, specifications and tasks | Product implementation |
| `milestones-defined` | Start the named implementation scope | `implementation` after exact STATUS assignments and prerequisites | Unreleased tasks, publication |
| `implementation` | Complete the authorized delivery scope | `accepted` after required review, evidence, documentation and cleanup | Release/publication unless separately approved |

Record each owner's request with date, source, affected scope and authorized next stage.
Use the meaning of an explicit request, not a secret passphrase. “Looks good”, a teammate notification, file existence or a passing build is not a transition.
An ambiguous “continue” does not cross an unapproved stage gate. Ask one focused question while continuing already-authorized independent work.
Pause and blocked are execution conditions in STATUS, not permission to skip stages.

```mermaid
flowchart TD
    Draft[Draft and bounded research] --> PlanGate{Owner requests PLAN?}
    PlanGate -->|No| Draft
    PlanGate -->|Yes| Packet[PLAN, READINESS, SPEC, STATUS, TASKS and context]
    Packet --> Review{Actual packet ready?}
    Review -->|No| Revise[Resolve findings in owning documents]
    Revise --> Packet
    Review -->|Yes| MilestoneGate{Owner requests milestone folders?}
    MilestoneGate -->|No| HoldPlan[Keep reviewed plan; await owner decision]
    HoldPlan --> MilestoneGate
    MilestoneGate -->|Yes| Milestones[Expand selected milestones and review their contracts]
    Milestones --> StartGate{Owner starts implementation and STATUS releases paths?}
    StartGate -->|No| HoldWork[Keep implementation held]
    HoldWork --> StartGate
    StartGate -->|Yes| Deliver[Source, existing checks, missing regressions and review]
    Deliver --> Accepted{Required evidence, guides and cleanup complete?}
    Accepted -->|No| Correct[Bounded correction or explicit blocker]
    Correct --> Deliver
    Accepted -->|Yes| Close[Record acceptance; publication stays separate]
```

*Each gate records an observable decision; a document or review never starts the next phase by itself.*

## Stage 1: grow DRAFT

Create `.orchestrator/plans/<name>/DRAFT.md` first. Do not create an empty downstream packet as scaffolding.
Add `research/README.md`, topic notes and `prompts/CONTEXT.md` when they have content needed for this discussion.
Until STATUS exists, the draft owns bounded research assignments and current authorization.

DRAFT must capture:
- Goal, user outcomes, exclusions, current authority and pending next gate.
- Accepted owner decisions with date/source, separate from proposed interfaces or methods.
- Inspected current behavior, candidate revision, affected producers/consumers and known defects.
- Whole-application workflow inventory and the change's place within those workflows.
- Proposed target flows, alternatives, tradeoffs, constraints, failure/cancellation/recovery and data ownership.
- Source-backed research, measured evidence with conditions, negative results and proof limits.
- Answerable technical questions versus unresolved product decisions.
- Requirement/decision identifiers and links to the exact supporting material.

Use the labels `accepted`, `proposed`, `inspected`, `verified`, `observed defect` and `pending` accurately.
Keep superseded decisions with an explicit replacement reference. Never recycle retired IDs.
Existing APIs are evidence, not immutable requirements. State behavior before selecting an API or folder.

## Research and bounded proofs

Use `research/<topic>.md` for packet-specific research. Its README records question, source, result, claim type and consuming decision.
Reuse existing `.orchestrator/findings/` notes for cross-roadmap findings by link; do not copy their bodies or move historical evidence automatically.
Group findings by topic rather than keeping a growing chronological search transcript.
Use semantic discovery for unknown implementations, exact search for known identifiers, then read the relevant owners and callers.
Use official public documentation for external API facts. Record version/revision, URL, date and uncertainty.

Every research/proof assignment names outcome, one owner, exact paths, consumed evidence, allowed commands, finite fixtures/runtime and cleanup.
Discover roles from project TEAM and actual teammate identities. Do not import a fixed roster from another project.
Do not start delegates, probes, installations, services or real-provider requests without their required authorization.
Stop the investigation when its question is answered or a bounded blocker is established.
Mock success proves its stated model only. A characterized defect is not accepted behavior.

## Stage 2: create the planning packet

On explicit conversion request, preserve DRAFT and create `PLAN.md` as the chosen delivery design.
PLAN names candidate milestones, but no milestone directories are created yet.
Then establish the following packet owners using the reference templates:

| File | Responsibility |
| --- | --- |
| `PLAN.md` | Selected outcomes, exclusions, candidate milestones, dependency order, obligation map and phase gates |
| `READINESS.md` | Review of the actual packet, blocking findings, proof-method gaps and next gate; begins pending |
| `SPEC.md` | Release-wide behavior, shared interfaces, invariants, target app workflows and finite acceptance cases |
| `STATUS.md` | Sole current ledger: stage, authorizations, assignments, holds, resources, receipts and next action |
| `TASKS.md` | Proposed coherent deliverables, exact owners/paths, dependencies, commands, acceptance and cleanup |
| `research/README.md` | Links to topic research and reused findings with disposition |
| `prompts/CONTEXT.md` | Compact recovery map for this roadmap, current authority links and consumed contracts |
| `prompts/<ROLE>.md` | Role-specific reading and release constraints; no duplicate permanent persona or live assignment |
| `prompts/SKILLS.md` | Exact baseline and task/role skill references required by this project |

Create `README.md` only when a navigation hub is needed. Add `CONTRACT.md` only for a separately owned shared boundary.
An `ACCEPTANCE.md` can index cross-cutting evidence; do not duplicate case definitions or live status there.
Keep short real content for each required owner, not empty boilerplate. A renamed or omitted owner needs an explicit project decision and mapping.
After STATUS is created, DRAFT's coordination section links to it and stops carrying live assignments.

Before marking the packet ready, check every accepted obligation against SPEC, task ownership and a finite proof method.
Resolve consumer dependencies, data/secret boundaries, migration policy, cancellation and cleanup before implementation examples become contracts.
Review source-backed assumptions and the current diff, not only a prior revision. Required independent review follows project authority.
Owner-only planning does not authorize launching a reviewer. Record which review was performed and leave required unperformed review pending.

## Stage 3: expand milestones only on request

When the owner explicitly names the plan and requests expansion:
1. Confirm the reviewed PLAN revision and exact selected milestones. Record the expansion decision in STATUS.
2. Create `milestones/M<number>-<topic>/` only for that selection, using stable IDs from PLAN.
3. Write each milestone's `SPEC.md` and `TASKS.md`; add a local `CONTRACT.md` only for a real shared boundary.
4. Move detailed milestone-only obligations to their new owning files with links. Root SPEC retains cross-cutting contracts; root TASKS becomes the delivery index.
5. Preserve requirement/task IDs and traceability. Record a move instead of leaving two active definitions.
6. Update PLAN, READINESS, research consumers and prompt context to the expanded layout. Keep one root STATUS rather than parallel milestone progress logs.
7. Review milestone dependencies, interfaces, cases and workflow diagrams together. Mark the result `milestones-defined`, with implementation held.

A dependency graph may permit disjoint work later. It does not itself release writers, shared builds or tests.
Creating all folders does not authorize all milestones. A separate owner start and current assignments are required.

## Application workflows and diagrams

Diagrams must describe the application, not only implementation tasks or package architecture.
Read `docs/workflows.md` and its linked guides before planning changed behavior.
Inventory the application's complete capability/workflow map, not only capabilities changed by this roadmap.
Reuse maintained diagrams for unaffected flows. Mark gaps explicitly and assign their documentation within approved scope.
Check setup, normal user journeys, background work, authentication, persistence, integrations, degraded operation, shutdown and recovery where applicable.
Record a capability as not applicable only with a concrete reason; do not invent product behavior to fill the map.
For each flow, identify actors, entry/preconditions, decisions, messages, state/persistence changes, outputs and failure/recovery.
Include cancellation, interruption, partial writes, retries and resource release where those states exist.

Use inline Mermaid in Markdown: flowcharts for decisions, sequence diagrams for interactions and state diagrams for lifetimes.
Keep exact schemas, limits and timing in adjacent prose/tables. Label current, planned and unverified behavior explicitly.
Give each flow one owning guide or specification anchor; link shared subflows instead of copying them.
The workflow index names flow, owning guide/diagram, source owner, existing check and evidence limit.

Before dependent source changes, update affected target diagrams in DRAFT/SPEC together with requirements and finite cases.
At acceptance, update the current product guides and `docs/workflows.md` to the implemented behavior.
Retain closed plans as history; current product guides must remain usable without internal roadmap links.
Missing current-flow documentation becomes a named documentation obligation, not a claim that the whole app is already covered.
Review prose, diagrams and cases together. A disagreement holds affected work; diagram presence or rendering does not prove runtime behavior.

## Stage 4: implement, verify and close

1. Record the owner's implementation start and release exact task paths, dependencies and operational windows in STATUS.
2. Implement one coherent source slice. The source owner checks compilation and relevant existing behavior before handoff.
3. Freeze consumed producer contracts before dependent edits. Add only missing regression tests after the completed source handoff.
4. Review the scoped diff, affected consumers, cases and evidence. Return product defects to their source owner.
5. Verify affected behavior, then run the project's closure gate on the completed candidate. Repeat evidence only for relevant changes, failures or unresolved concerns.
6. Update current workflows/guides, close resources, persist durable knowledge and perform the required secret checks before an authorized exact-path commit.
7. Record acceptance and remaining limits. Tags, push, publication and release operations retain their own owner gate.

Each task specifies starting state, operation, expected result/state changes, actual oracle, command/environment, fixture/runtime bounds and cleanup owner.
Track source review, compilation, synthetic transport, browser, real terminal, Docker and live-provider evidence separately.
A timeout does not cancel or join work. Unresolved cleanup is a failure; never delete a root beneath a possible writer or claim completion with residue.
Planning estimates are guidance; product limits and required functional/data/security outcomes remain requirements.

## Recovery, maintenance and completion check

At each user turn, review current authority and relevant memory; reuse unchanged loaded entries for the same task.
For a new or changed task, repeat exact-task discovery as the project contract requires. After compaction, reload required context and skill bodies.
Update a contract before dependent work when an owner changes behavior. Reopen only affected review/evidence and preserve unaffected results.
Persist durable findings/directives with repository evidence and read back the saved memory. Do not store transient status or secrets in memory.

Before handing off roadmap work, confirm:
- The current stage, next owner gate and exact permission are explicit; no later-stage files were created early.
- Each accepted obligation has one contract owner, a task or explicit deferral, and an evidence path.
- App workflow coverage, target diagrams, current-guide update tasks and failure/recovery cases agree.
- Role personas, project instructions, CONTEXT, skill manifest and task assignments have distinct owners and valid links.
- Paths, IDs, producer/consumer dependencies, shared-resource owners and finite cleanup are consistent.
- Scratch/scripts, environment-file exclusion and Gitleaks requirements are recorded in project AGENTS and checked for this handoff's scope.
- Evidence names actual revision, commands, results and limits. Missing tools or checks are reported, not silently waived.

Report result, current stage, next action and concrete blocker. Do not send a plan to work when the assigned next action is executable.

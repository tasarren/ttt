---
name: roadmap-packet-templates
description: Canonical document responsibilities, stage-specific layouts and compact templates for deterministic roadmap authoring.
---

# Roadmap packet templates

Read with the main skill before authoring packet files. Replace placeholders with actual scoped facts.
Templates describe required content; they do not authorize creating later-stage files.
Use uppercase canonical filenames consistently. Existing approved layouts retain their mapping until a scoped migration is authorized.

## Stage-specific layout

Draft stage starts with one discussion owner. Research and prompts appear only when needed:

```text
.orchestrator/plans/<name>/
├── DRAFT.md                 # Owner discussion, decisions and draft-stage authority
├── research/                # Packet-specific source evidence when needed
│   ├── README.md            # Questions, topic links and dispositions
│   └── <topic>.md           # One bounded investigation
└── prompts/                 # Recovery support when needed
    ├── CONTEXT.md           # Compact shared roadmap context
    ├── SKILLS.md            # Exact project skill references
    └── <ROLE>.md            # Current reading context for an actual role
```

After explicit plan conversion, add the planning owners. Milestone directories remain absent:

```text
.orchestrator/plans/<name>/
├── DRAFT.md                 # Preserved discussion and decision provenance
├── PLAN.md                  # Chosen delivery design and candidate milestones
├── READINESS.md             # Actual packet review and next gate
├── SPEC.md                  # Cross-cutting behavior, interfaces and workflow contracts
├── STATUS.md                # Single live authority and progress ledger
├── TASKS.md                 # Proposed deliverables and finite verification contracts
├── research/README.md       # Index of evidence consumed by the plan
└── prompts/CONTEXT.md       # Recovery map; SKILLS and role supplements beside it
```

Only after an owner request to expand the reviewed plan:

```text
.orchestrator/plans/<name>/milestones/
└── M<number>-<topic>/
    ├── SPEC.md              # Milestone behavior; links shared root contracts
    └── TASKS.md             # Detailed tasks; root TASKS links here
```

Add a local CONTRACT, research note or context supplement only when it has a separate concrete owner.
Do not create duplicate STATUS ledgers per milestone or a README that restates the entire specification.

## DRAFT.md

Required sections:
1. Purpose and desired observable outcomes.
2. Current authorization and next gate, including exact owner decision source/date.
3. Scope and exclusions, distinguishing accepted requirements from proposals.
4. Current behavior and affected source/consumer map, tied to a revision or working diff.
5. Application workflows: current guide links, missing coverage and proposed target diagrams.
6. Owner decision ledger: ID, decision, status, rationale and superseding reference when applicable.
7. Options and unresolved tradeoffs, with the simplest sufficient recommendation.
8. Research/proof index with actual methods, results and limits.
9. Pending product questions and bounded technical follow-up.
10. Draft coordination until STATUS takes ownership.

Do not mark a proposal accepted because a code example compiles. Do not replace an owner's words with a stronger inferred permission.

## PLAN.md

Required sections:
- Conversion authority, source DRAFT and reviewed candidate.
- Selected result, exclusions and explicit deferrals with reason/owner.
- Requirement map: accepted obligation, SPEC anchor, proposed task, workflow and proof case.
- Candidate milestones: stable ID/title, result, dependencies, producer contract, consumer and exit evidence.
- Delivery sequence and dependency diagram, including review and shared-resource constraints.
- Data/migration/security/compatibility consequences and package/file ownership.
- Verification strategy, existing checks, missing post-source regressions, bounded resources and cleanup.
- Current guide/workflow maintenance tasks.
- Next gate: explicit owner milestone-expansion request; implementation still held.

The dependency diagram supplements application diagrams; it cannot replace them.
Candidate milestone paths are proposals until expansion is authorized. Do not present nonexistent files as completed handoffs.

## SPEC.md

Required sections:
- Goal, scope, non-goals and originating requirements/decisions.
- Actors and complete affected user/system workflows, with current and target clearly identified.
- Inputs/outputs, types/schema owner, defaults, validation, limits and error categories.
- State transitions, durable writes, ownership, concurrency, cancellation, timeout, failure and recovery.
- Secret/data boundaries, compatibility and migration policy.
- Producer/consumer contracts and freeze points.
- Finite acceptance cases and explicit proof limits.
- Documentation owners and affected current-guide/index anchors.

Case shape:

| Case | Starting state | Operation | Expected result and state changes | Oracle/check | Bounds and cleanup |
| --- | --- | --- | --- | --- | --- |
| `<case-id>` | Concrete setup and owned resources | One user/system action | Required success/refusal, persistence and lifecycle outcome | Public result, logical state, real exit or other selected proof | Fixture limits, runtime, owner and all-path cleanup |

Every case must distinguish what is observed from what remains unknown. Avoid one test per diagram arrow or arbitrary count targets.
If a required proof has no bounded method, mark it pending in READINESS rather than inventing an unassigned probe.

## READINESS.md

Record review target and candidate revision, reviewer identity, reviewed inputs, actual method and verdict.
Use `pending`, `changes-required` or `ready-for-milestones` for planning disposition.
After expansion, explicitly review the milestone packet for implementation readiness; this is not implementation-start authority.

Checklist:
- Accepted obligations have contract/task/case owners or an explicit approved deferral.
- Shared contracts and affected consumers agree.
- App diagrams agree with prose, cases and data/secret boundaries.
- Required tools, skill loads, proof methods, fixtures, cleanup and operational windows are feasible.
- No overlapping writers or hidden build/service/dependency ownership.
- Context recovery and research sources are sufficient without replaying the chat history.
- No unresolved scope/behavior issue is disguised as an implementation detail.

Each blocker names scenario, violated requirement, exact path, smallest correction and remaining uncertainty.
Optional improvements stay proposals. An earlier verdict covers only unchanged material.

## STATUS.md

Put current authority first. Keep history below it, clearly superseded by current state.
Own these live facts once:
- Stage and owner decision that permits it; next gate still held.
- Active participants, exact task assignments and writable paths.
- Consumed frozen contracts and prerequisite handoffs.
- Current build/install/service/browser/Docker owners and resource cleanup obligations.
- Blockers, next responsible actor and exact action.
- Actual skill-load references and memory references when they change.
- Candidate commit plus reviewed working diff, commands/results, evidence and cleanup.

Task states can be `proposed`, `held`, `active`, `blocked`, `review` and `done`; define them once and use consistently.
`proposed` is not a released assignment. `done` requires accepted evidence and cleanup, not a source handoff or intended command.
Keep completed records concise and link detailed receipts. Do not copy the same live table into PLAN, TASKS and CONTEXT.

## TASKS.md

Each coherent task contains:

```markdown
## <stable-id> — <observable result>

Outcome: <required behavior or evidence>
Owner: <actual role; no assignment until STATUS releases it>
Prerequisites: <contract/source/review handoffs>
Writable paths: <exact files, including conditional additions>
Consumed context: <specific SPEC, research, workflow and prompt links>
Contract changes: <owning requirements and affected consumers>
Boundaries: <excluded behavior, paths and operations>
Acceptance: <case IDs and starting-state/action/result summary>
Checks: <exact commands, directory, environment and candidate>
Resources: <fixtures, counts, runtime bounds, service/build owner>
Cleanup: <all-path ownership and observable settlement>
Handoff: <recipient, artifacts, results and proof limits>
Stop condition: <concrete blocker or required owner decision>
```

Define behavior before source, source before new regression code. Consumers wait for their producer's tested public contract.
Do not split every assertion into a task or add a test framework because evidence is missing.
After milestone expansion, detailed tasks live in the corresponding milestone and root TASKS links their stable IDs/dependencies.

## research/README.md and topic notes

Index each topic by question, author, date, source revision, claim type, result and consuming decision/task.
A topic note contains method, exact references, inspected facts, alternatives, uncertainty, conclusion and proof limits.
Keep raw logs/captures in `.orchestrator/tmp`; retain safe findings in the note.
Link existing shared findings and memory evidence rather than copying them.
For no outstanding research, state that fact in the index instead of creating empty topic files.

## prompts/CONTEXT.md

Include:
- Project/repository and active packet, canonical coordination location and any explicitly authorized worktree split.
- Product purpose and compact settled direction needed across roles.
- Links to current STATUS authority, PLAN/SPEC/TASKS, READINESS and the app workflow index.
- Frozen producer contracts, pending decisions and existing evidence needed to resume.
- Recovery order: AGENTS, TEAM/profile, this context, current authority, role supplement, SKILLS and exact task inputs.
- Links to relevant research, not whole historical transcripts.

CONTEXT routes to live assignments; it does not own another progress table or hard-code transient pane IDs/model selections.
When no roadmap-specific assignment exists, recovery does not become an audit or implementation task.

## Role supplements and SKILLS.md

`prompts/<ROLE>.md` names the stable reusable profile, this release's relevant contracts, affected consumers and task-specific cautions.
Keep persona/model definitions in the reusable profile and responsibilities in TEAM. Do not repeat the entire root policy.
Use only actual project roles, and do not create prompts for inactive imaginary seats.

`prompts/SKILLS.md` names baseline bodies, applicable companions, load conditions, local fallbacks and relevant project overrides.
A router is not its companions. Examples from a skill do not replace the project's runtime/test conventions.
The manifest is a reading map, not a claim those bodies were loaded; actual load receipts belong in STATUS/handoffs.

## Stage walkthroughs before handoff

| Input | Expected action |
| --- | --- |
| “Explore this release” | Grow DRAFT and bounded research/context; no PLAN or milestone folders |
| “Convert DRAFT to PLAN” | Create planning packet with review pending; no milestone folders or code |
| “Plan looks good” | Record feedback; do not infer milestone expansion or implementation start |
| “Create M1 and M2 from this plan” | After readiness, create only those milestone folders and contracts; implementation held |
| “Start M1” | Release eligible exact tasks through STATUS; M2 remains held unless separately started |
| Existing accepted packet resumes after restart | Recover current authority and preserve completed evidence; do not rebuild the packet |
| Contract changes after review | Update owning contract/diagrams; reopen affected review and evidence only |
| Gitleaks missing or reports a finding | Report unavailable/failed secret check; do not commit or claim a clean scan |

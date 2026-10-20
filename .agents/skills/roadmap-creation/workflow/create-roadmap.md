# Create and grow a roadmap

Follow this procedure for every roadmap, release, standalone plan and milestone. The same request at the
same stage must produce the same files and the same next gate.

Loading this skill gives no permission to move a stage. Only the owner's explicit request does.

## Recover before acting

At the start of every session, and after context compaction:

1. Read the project `AGENTS.md` and the plans root `AGENTS.md`.
2. Read the root `STATUS.md`, then the `STATUS.md` of the folder you work in.
3. Read the core files of the current stage in that folder.
4. Confirm the repository, branch, writable paths and allowed commands.
5. Preserve unfinished and unrelated changes. Never rebuild or renumber an existing plan to fit a template.

The owner's decisions control required behavior. `AGENTS.md` controls standing rules. `STATUS.md`
controls the current scope and assignments. Old plans, memory and examples cannot override them. If two
owners conflict, ask before the affected action.

## Owner gates

A new stage starts only after the owner explicitly requests it. Record each request in the folder's
`DECISIONS.md` or `BRAINSTORM.md` as a `DEC` with date, source and the stage it allows.

These are not requests: "looks good", a passing build, a review verdict, a file that exists, a teammate
message, or an unclear "continue". When a request is unclear, ask one focused question. Continue only
work that is already authorized.

## Stage walkthrough

| Owner request | Agent action | Still held |
| --- | --- | --- |
| "Let's plan X" with no plan yet | Create the folder with `STATUS.md` and `BRAINSTORM.md`. Ask one question at a time. | Draft, plan, folders, code |
| "Write the draft" | Record the gate `DEC`. Create `DRAFT.md`. | Plan, folders, code |
| "Write the plan" | Record the gate `DEC`. Create `PLAN.md` (or `ROADMAP.md` at the root), `SPEC.md`, `DECISIONS.md`, `ACCEPTANCE.md`, `READINESS.md`. | Child folders, code |
| "Plan looks good" | Record the feedback. | Everything after planning |
| "Create the releases" (roadmap) | Record the gate `DEC`. Create each release folder with `STATUS.md` and `DRAFT.md` or `PLAN.md`. | Release work |
| "Create M01 and M02" (release) | Record the gate `DEC`. Create only those milestone folders, each with `SPEC.md`. | Other milestones, code |
| "Write the tasks for M01" | Create `M01/TASKS.md` with `TASK` sections. | Implementation |
| "Start M01" | Follow [deliver.md](deliver.md). | Other milestones, publication |
| Session resumes after a break | Recover, then continue the recorded stage. | Nothing new |
| A contract changes after review | Update the owning file and its diagrams. Reopen only the affected review and cases. | Unaffected results stay |

## Brainstorm

Use the brainstorm stage when the request is vague, or when the owner wants to discuss before a draft.

1. Read the sources the owner names. Explore only what answers a known question.
2. List every open question as a `QST`. Order them so that foundational questions come first.
3. Ask one question at a time. Give two to four options, a recommendation and its reason.
4. Record each answer immediately as a `DEC` in `BRAINSTORM.md`. Answering a question can add new ones.
5. When no question is open, draw the design: hierarchy, structures, order, workflows and what calls what.
   Run `check` and let the owner review the site.
6. List gaps that the diagrams expose as points for review, each with a proposed answer.
7. Ask the owner whether anything is missing. Stop only after the owner confirms.

Never propose a final design during brainstorm questions. Never start implementation from a brainstorm.

## Draft

`DRAFT.md` captures what is known before the design is chosen:

- Purpose, outcomes, exclusions and the next gate.
- Owner decisions with date and source, apart from proposals.
- Inspected current behavior at a named revision, and the affected producers and consumers.
- The whole application's workflow map and where this change fits. Mark missing coverage.
- Options, tradeoffs and the simplest sufficient recommendation.
- Research as `FND` rows with sources, dates and limits. Open questions as `QST` rows.

Existing APIs are evidence, not fixed requirements. Describe the required behavior before choosing an API
or a folder.

## Plan

On the owner's request, keep the draft and create the planning files from `templates/`. `PLAN.md` holds
the chosen design. It names candidate milestones, but does not create their folders.

Before marking the plan ready:

1. Map every accepted requirement to a specification section, a task and an acceptance case.
2. Resolve consumer dependencies, data and secret boundaries, migration, cancellation and cleanup.
3. Review the actual files, not an earlier revision. Record the review in `READINESS.md`.
4. Run `check`. Fix every problem.

Short real content is better than empty headings. Do not create a file that has nothing to say yet.

## Decompose

On the owner's request:

1. Confirm the reviewed plan revision and the exact children to create. Record the `DEC`.
2. Create only the selected folders. A release gets `STATUS.md`. A milestone gets `SPEC.md` with its card.
3. Move child-only content from the parent into the child, with links. Keep cross-cutting contracts in the
   parent `SPEC.md`. Do not leave two active definitions of the same ID.
4. Keep one `STATUS.md` per release. Milestones do not have their own status file.
5. Run `check`.

Creating all folders does not authorize all work. Each child starts only on its own owner request.

## Research and evidence

- Store research as `FND` definitions on a `type: research` page, or in `DRAFT.md`.
- Each finding names its question, method, exact sources, date, result and limits.
- Use official documentation for external facts. Record the version, URL and date.
- Keep raw logs and captures outside the plans folder. Keep the safe summary in the finding.
- Stop an investigation when its question is answered or a bounded blocker is clear.
- A mocked result proves only the mock. A known defect is not accepted behavior.

## Hand off

Before handing off plan work, confirm:

- The current stage, the next owner gate and the exact permission are written in `STATUS.md`.
- No later-stage file exists early.
- Each requirement has one owner file, a task or an approved deferral, and an acceptance case.
- Diagrams, requirements and cases agree.
- `check` passes. Report any check you could not run, with the reason.

Report the result, the current stage, the next action and any concrete blocker.

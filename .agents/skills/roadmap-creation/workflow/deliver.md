# Deliver a release or milestone

Use this procedure after the tasks exist and the owner explicitly starts implementation.

## Start

1. Record the owner's start request as a `DEC` with date, source and the exact scope.
2. In `STATUS.md`, record assignments, writable paths, the starting revision and any shared resource
   owner (build, service, browser, container).
3. Set the first released task to `in-progress`. Leave other tasks as they are.

A dependency graph can allow parallel work. It does not release a task by itself. Only `STATUS.md` does.

## Implement

1. Implement one coherent task. Check compilation and the relevant existing behavior before handoff.
2. Freeze a producer contract before a consumer depends on it.
3. Add only the missing regression checks after the source change is complete.
4. Review the change, its consumers, its cases and its evidence. Return a defect to the task owner.
5. Set the task to `done` only when its evidence is accepted and its cleanup is finished.

Each task records:

- The starting state and the operation.
- The expected result and state changes, and how they were observed.
- The exact commands, folder and environment.
- The fixture and time limits.
- The cleanup and who owns it.

A timeout does not cancel work. Unfinished cleanup is a failure. Never claim completion while residue
remains.

## Evidence

Record evidence with the task or the acceptance case:

- The revision or working tree.
- The commands and their results.
- What the evidence does not prove.

Keep source review, compilation, unit tests, browser checks, real runtime checks and live-provider checks
separate. One kind does not replace another. Report a missing tool or check. Do not waive it silently.

## Status history

`STATUS.md` holds the current state only.

1. Before you replace a section, copy it under today's date into `history/YYYY-MM.md`, newest first.
2. Create the month file from `templates/history.md` when it does not exist.
3. Keep `STATUS.md` at 150 lines or less. `check` fails above that.

## Accept

A release is accepted when all three conditions are true:

- Every `ACC` case is `done` with evidence, and at least one case exists.
- `READINESS.md` records `Verdict: accepted` with the reviewer and the reviewed revision.
- `check` passes.

A milestone is accepted when all its tasks are `done`.

Before acceptance, also update the current product guides and workflow diagrams to the implemented
behavior. Closed plans stay as history. Current guides must work without links into the plans folder.

## Publish

Publication, tags, pushes and release operations are separate owner gates. Acceptance does not authorize
them. Record each one as its own `DEC` when the owner requests it.

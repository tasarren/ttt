# Writing plans

Plans are read by owners, teammates and future agents who do not have this conversation. Write so that
a reader can act on a page without asking the author.

## Use asd-ste100

Load the `asd-ste100` skill before writing or editing any plan text: roadmaps, drafts, plans, specs,
decisions, tasks, acceptance cases, findings, status updates and ID titles. Apply its practical profile:

- Lead with the result and its effect. Give the next action when one exists.
- Use one name for one thing. The project glossary decides the name.
- Name the actor: "The daemon rejects the request", not "The request is rejected".
- Put a condition before its instruction: "If the check fails, stop the import."
- One instruction per sentence. Numbered steps when order matters.
- Keep sentences short: about 20 words for instructions, 25 for descriptions.
- Keep uncertainty exact. "May have failed" does not become "failed". "Should" does not become "must".
- No semicolons in prose. No idioms. No unsupported praise.

The `asd-ste100` linter is optional. Its exit code is not a gate and `check` does not run it.

## Keep facts, decisions and proposals apart

Label every claim with what it is:

| Label | Meaning |
| --- | --- |
| Owner decision | The owner said it, with date and source. Record it as a `DEC`. |
| Inspected | Read in source code or documents at a named revision. |
| Measured | Observed by running something, with the command, environment and limits. |
| Proposed | The author suggests it. Not approved. |
| Open | Unknown. Record it as a `QST`. |

A passing build, a rendered diagram or a code example that compiles proves only itself. Do not upgrade
a proposal to a decision because it was written down. Keep superseded decisions and link the replacement.

## Name things once

- Before using a new name for a concept, add it to `GLOSSARY.md`, or use the existing term.
- Add a "Do not use" word only when it is a true synonym of the term.
- Keep code identifiers, commands, product names and quotations exact. Explain how they relate to the
  glossary term instead of renaming them.
- Put historical text and source quotations in block quotes. `check` does not apply glossary rules there.

## Diagrams

Draw the product, not only the tasks. Each workflow diagram shows actors, inputs, decisions, state
changes, outputs, and failure and recovery paths where they exist.

| Diagram | Use for |
| --- | --- |
| `flowchart` | Decisions, order, hierarchy, ownership |
| `sequenceDiagram` | Messages between actors over time |
| `stateDiagram-v2` | Lifecycles and allowed transitions |
| `erDiagram` | Concepts and their relationships |

- Give each diagram an ID heading when other pages refer to it: `## WFL-04 — Send a message`.
- Write a legend for edge styles. For example: solid arrow means "owns or comes next", dashed arrow means
  "references or optional".
- Label current, planned and unverified behavior. An arrow does not approve a proposal or prove runtime
  behavior.
- Keep exact schemas, limits and timings in a table next to the diagram, not only in node labels.
- Prefer top-to-bottom layout for more than five nodes in a row. Wide diagrams are hard to read.

## Tasks and acceptance cases

A task section contains:

```markdown
## TASK-07 — <observable result>

- Status: proposed
- Outcome: <required behavior or evidence>
- Depends on: TASK-05, DEC-03
- Writable paths: <exact files>
- Acceptance: ACC-04
- Checks: <exact commands>
- Cleanup: <what the task removes on every exit path>
```

An acceptance case row contains a starting state, one action, the expected result and state changes, the
oracle (how to observe the result), bounds and cleanup, status and evidence. Each case is finite. Do not
write one case per diagram arrow.

## Status updates

`STATUS.md` holds only the current state: owner authority and next gate, assignments, blockers, the
current candidate and its evidence. When the state changes, move the old state to `history/YYYY-MM.md`
under a dated heading. `check` fails when `STATUS.md` has more than 150 lines.

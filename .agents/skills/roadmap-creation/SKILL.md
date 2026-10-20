---
name: roadmap-creation
module: roadmap-creation
description: >-
  Create, maintain and view standard project roadmaps, release plans, milestones, tasks and acceptance
  cases, with a local website viewer and a check command. Use when planning a project, brainstorming a
  feature, writing ROADMAP, BRAINSTORM, DRAFT, PLAN, SPEC, DECISIONS, TASKS, ACCEPTANCE, READINESS or
  STATUS files, decomposing a release, recording decisions, or previewing and checking plan Markdown.
keywords: [roadmap, plan, milestone, release, tasks, acceptance, spec, decisions, brainstorm, mermaid, viewer]
includes: [workflow/create-roadmap.md, reference/standard.md]
---

# Roadmap creation

One standard for plans in every project: fixed folders and file names, readable IDs, one status
vocabulary and stages derived from the files. A viewer turns the plans folder into a website, and
`check` fails on anything that breaks the standard.

## Before you write

1. Load the `asd-ste100` skill. Every plan sentence follows it. See [writing.md](reference/writing.md).
2. Read the plans root `AGENTS.md`. If it is missing, copy [templates/AGENTS.md](templates/AGENTS.md).
3. Follow [create-roadmap.md](workflow/create-roadmap.md). Move a stage only on an explicit owner request.

## Quick start

Install once, inside this skill folder (pnpm only):

```sh
pnpm install --frozen-lockfile
```

Run the commands from anywhere. `<plans>` is the folder that holds the root `STATUS.md`:

```sh
node <skill>/scripts/cli.ts serve <plans>            # live site at http://127.0.0.1:4317, reloads on save
node <skill>/scripts/cli.ts build <plans>            # static site in <plans>/.site, or --out <dir>
node <skill>/scripts/cli.ts check <plans>            # all rules plus a headless browser pass
node <skill>/scripts/cli.ts check <plans> --static   # rules only, no browser
```

`check` looks for a browser in this order: `--chrome <path>`, `CHROME_PATH`, Chromium, Chrome, Edge.
Add `.site/` to the project's `.gitignore`.

## New project

1. Create the plans root with `AGENTS.md`, `STATUS.md`, `GLOSSARY.md` and `BRAINSTORM.md` from
   [templates/](templates/).
2. Set `project:` and any project ID `prefixes:` in the root `STATUS.md` frontmatter.
3. Run `check`, then `serve`, and share the link with the owner.

## Which file to read

| Task | Read |
| --- | --- |
| Folder layout, file names, frontmatter, IDs, status, stages, check rules | [reference/standard.md](reference/standard.md) |
| Wording, labels for facts and proposals, diagrams, task and case fields | [reference/writing.md](reference/writing.md) |
| A project's plans `AGENTS.md` | [reference/agents-rules.md](reference/agents-rules.md), [templates/AGENTS.md](templates/AGENTS.md) |
| Brainstorm, draft, plan, decompose, hand off | [workflow/create-roadmap.md](workflow/create-roadmap.md) |
| Implementation, evidence, status history, acceptance | [workflow/deliver.md](workflow/deliver.md) |
| A complete working example | `tests/fixtures/valid/` |

## Hard rules

- One owner per fact. A fact lives in one file. Other files link to it.
- Create a file only when its stage starts. Never create an empty file.
- Define each ID once. Never reuse a retired ID number.
- Keep facts, owner decisions, proposals and open questions apart.
- `STATUS.md` holds the current state only, at most 150 lines.
- Run `check` before every handoff and commit. Report any check you could not run.

## Styling a project

Name a CSS file in the root `STATUS.md` with `theme: <path>`. The file can import the app's Tailwind theme
and set the viewer tokens:

```css
@import "../packages/ui/src/theme.css";
:root { --color-accent: light-dark(var(--color-brand-700), var(--color-brand-300)); }
```

Tokens: `--color-surface`, `--color-panel`, `--color-raised`, `--color-text`, `--color-muted`,
`--color-border`, `--color-accent`, `--color-focus`, `--status-<status>`, `--font-sans`, `--font-mono`.

## Maintaining the skill

Run `pnpm run verify` in this folder: typecheck, lint, tests and `check` on the valid fixture. When the
standard changes in a way projects must follow, raise `STANDARD_VERSION` in `scripts/site.ts` and
`roadmap_standard` in `templates/AGENTS.md` together.

---
roadmap_standard: 1
---

# Plans rules

These rules apply to every file in this plans folder. They come from the `roadmap-creation` skill,
standard version 1. Change the project section only. Update the rest from the skill's
`templates/AGENTS.md` when `check` reports a newer standard.

## Standard

- Follow the `roadmap-creation` standard for folders, core files, frontmatter, IDs, status and stages.
- Load the `roadmap-creation` skill before creating or changing a plan. Load `asd-ste100` before writing
  plan text.
- Run `check` on this folder before every handoff and every commit. Fix every reported problem.

## Names

- Use the names in [GLOSSARY.md](GLOSSARY.md). Add a term there before using a new name for a concept.
- Keep code identifiers, commands, product names and quotations exact. Explain their relation to the
  glossary term instead of renaming them.
- Keep historical evidence and source quotations in block quotes, unchanged.

## IDs and status

- Use the standard ID codes: `REQ`, `DEC`, `QST`, `WFL`, `FND`, `RISK`, `GATE`, `TASK`, `ACC` and `M04`
  for milestones. Declare project codes in the root `STATUS.md` under `prefixes:`.
- Define each ID once, in a heading or in the first cell of a table row. Never reuse a retired number.
- Use only the eight status words: `draft`, `proposed`, `approved`, `in-progress`, `blocked`, `done`,
  `superseded`, `rejected`.

## Stages and authority

- Move a folder to a new stage only after the owner explicitly requests it. Record the request as a `DEC`
  with date and source.
- Approval words, a passing build, a review or a file that exists do not start the next stage.
- Do not create files for a later stage early. Do not create empty files.
- Keep facts, owner decisions, proposals and open questions apart. Label each one.

## Files

- Keep `STATUS.md` at 150 lines or less. Move old state to `history/YYYY-MM.md`.
- Keep scratch files, logs and downloads outside this plans folder.
- Do not commit the generated `.site/` folder.

## Project section

Fill in the facts below for this project. Delete a line that does not apply.

- Plans root: `<path>`
- Release verification command: `<command>`
- Scratch folder: `<path>`
- Reusable scripts folder: `<path>`
- Project ID prefixes and their reason: `<CODE: reason>`
- Roles: `<role names and responsibilities, if the project uses named teammates>`

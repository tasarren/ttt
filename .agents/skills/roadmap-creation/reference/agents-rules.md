# Rules every project's plans AGENTS.md contains

Each project that uses this standard has `AGENTS.md` in its plans root. Copy
[templates/AGENTS.md](../templates/AGENTS.md) and fill in the project section. The rules above the
project section are the same in every project, so agents behave the same way everywhere.

`check` reads `roadmap_standard` from the frontmatter. When this skill raises its standard version,
`check` fails in every project whose `AGENTS.md` names an older version. Compare the project file with the
new template, apply the changes and raise the number.

## Why each rule exists

| Rule | Reason |
| --- | --- |
| Follow the roadmap-creation standard | One structure for every project, so the viewer and agents work everywhere |
| Load `asd-ste100` before writing | Plans are read by people and agents who were not in the conversation |
| Use `GLOSSARY.md` names | One name per concept; `check` enforces the "Do not use" column |
| Use standard ID codes and declared project prefixes | Links, the ID index and status checks depend on them |
| Run `check` before handoff and commit | Broken links, diagrams and IDs fail early |
| Move a stage only on an explicit owner request | Approval words, a passing build or a file that exists are not requests |
| Keep quotations and historical evidence in block quotes | Old names stay exact without failing the glossary rule |
| Keep scratch files outside the plans folder and do not commit `.site/` | The viewer reads every Markdown file in the plans folder |

## Project section

The template ends with a project section. Fill in only facts that differ per project:

- Where the plans root is, if not `.orchestrator/plans/` or `docs/plans/`.
- The verification command that a release must pass, for example `pnpm run check`.
- Where scratch files and reusable scripts go.
- Project ID prefixes and why each exists. Declare the codes in root `STATUS.md` `prefixes:`.
- Project roles, if the project uses named teammates. Keep live assignments in `STATUS.md`.

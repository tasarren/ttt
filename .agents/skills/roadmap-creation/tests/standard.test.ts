// Standard rules over real fixture files. Each broken case copies the valid fixture and changes one file.
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { loadSite } from "../scripts/site.ts"
import { validate } from "../scripts/validate.ts"

const valid = join(import.meta.dirname, "fixtures", "valid")
const scratch = mkdtempSync(join(tmpdir(), "roadmap-creation-test-"))
after(() => { rmSync(scratch, { recursive: true, force: true }) })

let copies = 0
function variant(edits: Record<string, string | ((text: string) => string) | null>): string {
  const root = join(scratch, String(copies++))
  cpSync(valid, root, { recursive: true })
  for (const [file, edit] of Object.entries(edits)) {
    const path = join(root, file)
    if (edit === null) { rmSync(path); continue }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof edit === "string" ? edit : edit(readFileSync(path, "utf8")))
  }
  return root
}

function rules(root: string): string[] {
  return validate(loadSite(root)).map((problem) => `${problem.file}:${problem.line} ${problem.rule}`)
}

test("valid fixture passes every rule", () => {
  assert.deepEqual(validate(loadSite(valid)), [])
})

test("site model reads cards, settings, IDs and glossary", () => {
  const site = loadSite(valid)
  assert.equal(site.project, "Example")
  assert.deepEqual(site.folders.map((folder) => `${folder.kind}:${folder.id}`), ["root:", "release:v1.0", "milestone:M01", "release:v1.1"])
  const release = site.folders.find((folder) => folder.id === "v1.1")!
  assert.deepEqual(release.dependsOn, ["v1.0"])
  assert.equal(release.outcome, "Users see widgets in a browser")
  assert.ok(site.prefixes.some((prefix) => prefix.code === "HIER"))
  assert.equal(site.definitions.get("DEC-01")?.supersededBy, "DEC-02")
  assert.equal(site.definitions.get("TASK-01")?.status, "done")
  assert.equal(site.definitions.get("HIER-01")?.title, "Folder hierarchy")
  assert.deepEqual(site.glossary.map((term) => term.term), ["Widget", "Widget store"])
  assert.deepEqual(site.glossary[0]!.avoid, ["gadget", "thing"])
})

test("stages derive from files, tasks and acceptance (BRAINSTORM D5)", () => {
  const stages = (root: string): Record<string, string | undefined> =>
    Object.fromEntries(loadSite(root).folders.map((folder) => [folder.id || "root", folder.stage]))
  assert.deepEqual(stages(valid), { "root": "implementing", "v1.0": "implementing", "M01": "implementing", "v1.1": "draft" })

  const allDone = variant({
    "v1.0/milestones/M01-core/TASKS.md": (text) => text.replace("in-progress", "done"),
    "v1.0/ACCEPTANCE.md": (text) => text.replace("| proposed |", "| done |"),
  })
  assert.equal(stages(allDone)["M01"], "accepted", "milestone accepted when all tasks are done")
  assert.equal(stages(allDone)["v1.0"], "implementing", "release needs READINESS accepted too")

  const accepted = variant({
    "v1.0/milestones/M01-core/TASKS.md": (text) => text.replace("in-progress", "done"),
    "v1.0/ACCEPTANCE.md": (text) => text.replace("| proposed |", "| done |"),
    "v1.0/READINESS.md": "---\nstatus: done\n---\n\n# Readiness\n\nVerdict: accepted\n",
  })
  assert.equal(stages(accepted)["v1.0"], "accepted")

  const noCases = variant({
    "v1.0/milestones/M01-core/TASKS.md": (text) => text.replace("in-progress", "done"),
    "v1.0/ACCEPTANCE.md": "---\nstatus: draft\n---\n\n# Acceptance\n",
    "v1.0/READINESS.md": "---\nstatus: done\n---\n\n# Readiness\n\nVerdict: accepted\n",
  })
  assert.notEqual(stages(noCases)["v1.0"], "accepted", "accepted needs at least one ACC")

  const brainstorm = variant({ "v1.1/DRAFT.md": null, "v1.1/BRAINSTORM.md": "---\nstatus: draft\n---\n\n# Brainstorm\n" })
  assert.equal(stages(brainstorm)["v1.1"], "brainstorm")
  const planning = variant({ "v1.1/PLAN.md": "---\nstatus: draft\n---\n\n# Plan\n" })
  assert.equal(stages(planning)["v1.1"], "planning")
})

test("milestone status derives from its tasks", () => {
  const site = loadSite(valid)
  assert.equal(site.folders.find((folder) => folder.id === "M01")?.status, "in-progress")
})

test("each rule reports its own name and line", () => {
  const cases: [string, Record<string, string | ((text: string) => string) | null>, string][] = [
    ["link", { "ROADMAP.md": (text) => text.replace("v1.1/STATUS.md)", "v9/STATUS.md)") }, "ROADMAP.md:12 link"],
    ["fragment", { "ROADMAP.md": (text) => text.replace("#widget", "#nothing") }, "ROADMAP.md:21 link"],
    ["frontmatter yaml", { "v1.1/DRAFT.md": "---\nstatus: [draft\n---\n\n# Draft\n" }, "v1.1/DRAFT.md:1 frontmatter"],
    ["frontmatter status", { "v1.1/DRAFT.md": "# Draft\n" }, "v1.1/DRAFT.md:1 frontmatter"],
    ["page-type", { "v1.1/notes.md": "# Notes\n" }, "v1.1/notes.md:1 page-type"],
    ["page status word", { "v1.1/DRAFT.md": (text) => text.replace("status: draft", "status: wip") }, "v1.1/DRAFT.md:1 status"],
    ["status per prefix", { "v1.0/SPEC.md": (text) => text.replace("restart | approved", "restart | done") }, "v1.0/SPEC.md:11 status"],
    ["superseded", { "v1.0/DECISIONS.md": (text) => text.replace("| DEC-02 |\n", "| |\n") }, "v1.0/DECISIONS.md:9 superseded"],
    ["id-format", { "v1.0/SPEC.md": (text) => text.replace("WFL-01 — Store", "W01 — Store") }, "v1.0/SPEC.md:13 id-format"],
    ["id-format digits", { "v1.0/SPEC.md": (text) => text.replace("| REQ-01 | The tool", "| REQ-1 | The tool") }, "v1.0/SPEC.md:11 id-format"],
    ["id-duplicate", { "v1.1/DRAFT.md": (text) => `${text}\n## REQ-01 — Again\n` }, "v1.1/DRAFT.md:12 id-duplicate"],
    ["id-undefined", { "v1.1/DRAFT.md": (text) => `${text}\nSee REQ-99.\n` }, "v1.1/DRAFT.md:12 id-undefined"],
    ["glossary", { "v1.1/DRAFT.md": (text) => `${text}\nEach gadget appears once.\n` }, "v1.1/DRAFT.md:12 glossary"],
    ["status-size", { "STATUS.md": (text) => text + "line\n".repeat(150) }, "STATUS.md:151 status-size"],
    ["stage", { "v1.1/DRAFT.md": null }, "v1.1/STATUS.md:1 stage"],
    ["tasks beside milestones", { "v1.0/TASKS.md": "---\nstatus: draft\n---\n\n# Tasks\n" }, "v1.0/TASKS.md:1 stage"],
    ["depends-on", { "v1.1/STATUS.md": (text) => text.replace("[v1.0]", "[v0.9]") }, "v1.1/STATUS.md:1 depends-on"],
    ["depends-on cycle", { "v1.0/STATUS.md": (text) => text.replace("title: Core", "title: Core\ndepends_on: [v1.1]") }, "depends-on"],
    ["agents-rules missing", { "AGENTS.md": null }, "AGENTS.md:1 agents-rules"],
    ["agents-rules old", { "AGENTS.md": (text) => text.replace("roadmap_standard: 1", "roadmap_standard: 0") }, "AGENTS.md:1 agents-rules"],
  ]
  for (const [name, edits, expected] of cases) {
    const found = rules(variant(edits))
    assert.ok(found.some((line) => line.includes(expected)), `${name}: expected "${expected}", got ${JSON.stringify(found)}`)
  }
})

test("glossary terms, code and quotes do not trigger forbidden words", () => {
  const root = variant({
    "GLOSSARY.md": (text) => `${text}| Thing store | Storage for things | — |\n`,
    "v1.1/DRAFT.md": (text) => `${text}\nThe Thing store keeps data. Run \`gadget\`.\n\n> A gadget quote stays unchanged.\n`,
  })
  assert.deepEqual(rules(root).filter((line) => line.includes("glossary")), [])
})

test("preserved and history pages keep their original words", () => {
  const root = variant({
    "v1.1/notes.md": "---\ntype: research\npreserved: true\n---\n\n# Notes\n\nThe user said gadget.\n",
    "history/2026-10.md": (text) => `${text}\nEach gadget was a thing.\n`,
  })
  assert.deepEqual(rules(root).filter((line) => line.includes("glossary")), [])
})

test("glossary problems point at the line inside a paragraph", () => {
  const root = variant({ "v1.1/DRAFT.md": (text) => `${text}\nFirst line.\nSecond line names a gadget.\n` })
  assert.ok(rules(root).includes("v1.1/DRAFT.md:13 glossary"), JSON.stringify(rules(root)))
})

test("IDs in code, links and quotes are not definitions", () => {
  const root = variant({
    "v1.1/DRAFT.md": (text) => `${text}\n\`REQ-77\` is code.\n\n> REQ-78 is quoted history.\n\n## [REQ-01](../v1.0/SPEC.md#req-01) — link\n`,
  })
  const found = rules(root)
  assert.ok(!found.some((line) => line.includes("REQ-77")))
  assert.ok(!found.some((line) => line.includes("id-duplicate")), JSON.stringify(found))
})

test("a new project from the quick-start templates passes check", () => {
  const root = join(scratch, "new-project")
  mkdirSync(root)
  for (const name of ["AGENTS.md", "STATUS.md", "BRAINSTORM.md", "GLOSSARY.md"]) {
    cpSync(join(import.meta.dirname, "..", "templates", name), join(root, name))
  }
  const site = loadSite(root)
  assert.deepEqual(validate(site), [])
  assert.equal(site.folders[0]!.stage, "brainstorm")
})

test("every template parses and uses only standard status words", () => {
  const root = join(scratch, "templates")
  cpSync(join(import.meta.dirname, "..", "templates"), root, { recursive: true })
  const site = loadSite(root)
  assert.deepEqual(site.problems, [], "frontmatter and status words in templates are valid")
})

test("standalone plan folders stay out of release progress", () => {
  const root = variant({
    "notes/STATUS.md": "---\nstatus: draft\n---\n\n# Notes status\n",
    "notes/PLAN.md": "---\nstatus: draft\n---\n\n# Notes plan\n\n## TASK-09 — Notes task\n\nStatus: done\n",
  })
  const site = loadSite(root)
  assert.equal(site.folders.find((folder) => folder.id === "notes")?.kind, "plan")
  assert.equal(site.folders[0]!.tasks.total, 2, "root counts only release tasks")
  assert.deepEqual(validate(site), [])
})

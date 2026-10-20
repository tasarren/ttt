// Static check rules over the site model. Each problem names a file, a line and a rule.
import type { Token } from "markdown-it"
import { CoreFile, lineOf, prefixOf, resolveLink, show, STANDARD_VERSION } from "./site.ts"
import type { Folder, Page, Problem, Site } from "./site.ts"

export const STATUS_LINE_LIMIT = 150

export function validate(site: Site): Problem[] {
  const problems: Problem[] = [...site.problems]
  const add = (page: Page | string, line: number, rule: string, message: string): void => {
    problems.push({ file: typeof page === "string" ? page : page.path, line, rule, message })
  }
  const pages = new Map(site.pages.map((page) => [page.path, page]))

  for (const page of site.pages) {
    // link: every relative link and fragment resolves inside the plans root.
    for (const link of page.links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link.href)) continue
      const { path, hash } = resolveLink(page.path, link.href)
      if (path.startsWith("../")) { add(page, link.line, "link", `${link.href} leaves the plans folder`); continue }
      const target = pages.get(path)
      if (!target) { add(page, link.line, "link", `${link.href} has no target`); continue }
      if (hash && !anchors(site, target).has(hash)) add(page, link.line, "link", `${link.href} has no #${hash} anchor`)
    }
    // page-type: a page is a core file, has a type, or lives in a history folder.
    const core = (CoreFile as readonly string[]).includes(page.name)
    if (!core && !page.type) add(page, 1, "page-type", "not a core file name; add frontmatter type:")
    // frontmatter: core files except AGENTS.md and GLOSSARY.md need a status.
    if (core && !page.status && !["AGENTS.md", "GLOSSARY.md"].includes(page.name)) add(page, 1, "frontmatter", "core file needs status:")
    // superseded: a superseded page names its replacement.
    if (page.status === "superseded") {
      const by = page.front["superseded_by"]
      if (typeof by !== "string") add(page, 1, "superseded", "status superseded needs superseded_by:")
      else if (!site.definitions.has(by) && !pages.has(resolveLink(page.path, by).path)) add(page, 1, "superseded", `superseded_by ${by} names no ID or page`)
    }
    if (page.name === "STATUS.md" && page.lines > STATUS_LINE_LIMIT) {
      add(page, STATUS_LINE_LIMIT + 1, "status-size", `${page.lines} lines; move old state to history/YYYY-MM.md (limit ${STATUS_LINE_LIMIT})`)
    }
  }

  // IDs: one definition each, every reference defined, and each status allowed for its prefix.
  for (const duplicate of site.duplicates) {
    const first = site.definitions.get(duplicate.id)!
    add(duplicate.page, duplicate.line, "id-duplicate", `${duplicate.id} is already defined at ${first.page.path}:${first.line}`)
  }
  for (const definition of site.definitions.values()) {
    const prefix = prefixOf(site, definition.prefix)
    if (definition.status && prefix && !prefix.statuses.includes(definition.status)) {
      add(definition.page, definition.line, "status", `${definition.id} cannot be ${definition.status}; ${prefix.code} allows ${prefix.statuses.join(", ")}`)
    }
    if (definition.status === "superseded" && (!definition.supersededBy || !site.definitions.has(definition.supersededBy))) {
      add(definition.page, definition.line, "superseded", `${definition.id} is superseded; add "Superseded by:" with a defined ID`)
    }
    if (definition.supersededBy && definition.status !== "superseded") {
      add(definition.page, definition.line, "superseded", `${definition.id} names a replacement but has no status superseded`)
    }
  }
  const reported = new Set<string>()
  for (const reference of site.references) {
    const key = `${reference.page.path}:${reference.line}:${reference.id}`
    if (site.definitions.has(reference.id) || reported.has(key)) continue
    reported.add(key)
    add(reference.page, reference.line, "id-undefined", `${reference.id} has no definition`)
  }

  glossary(site, add)
  folders(site, add)
  agents(site, add)
  return problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule))
}

export function anchors(site: Site, page: Page): Set<string> {
  const ids = new Set(page.headings.map((heading) => heading.id))
  for (const definition of site.definitions.values()) if (definition.page === page) ids.add(definition.anchor)
  if (page.path === "GLOSSARY.md") for (const term of site.glossary) ids.add(term.anchor)
  return ids
}

// Words in a term must not count as forbidden words: "chat" in "harness chat" is fine when that is a term.
function glossary(site: Site, add: (page: Page, line: number, rule: string, message: string) => void): void {
  const banned = site.glossary.flatMap((term) => term.avoid.map((word) => ({ word, term: term.term })))
  if (banned.length === 0) return
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const terms = site.glossary.map((term) => term.term).sort((a, b) => b.length - a.length)
  const allowed = terms.length ? new RegExp(`\\b(?:${terms.map(escape).join("|")})\\b`, "gi") : undefined
  const words = banned.map(({ word, term }) => ({ word, term, pattern: new RegExp(`\\b${escape(word)}\\b`, "i") }))
  for (const page of site.pages) {
    // Historical records keep their original words: history pages and pages marked preserved.
    if (page.path === "GLOSSARY.md" || page.type === "history" || page.front["preserved"] === true) continue
    let quote = 0
    for (const token of page.tokens) {
      if (token.type === "blockquote_open") quote++
      if (token.type === "blockquote_close") quote--
      if (token.type !== "inline" || quote > 0) continue
      const text = prose(token).replace(allowed ?? /$^/, " ")
      for (const { word, term, pattern } of words) {
        if (!pattern.test(text)) continue
        // Report the line inside a multi-line paragraph, not only where the paragraph starts.
        const offset = Math.max(0, token.content.split("\n").findIndex((line) => pattern.test(line.replace(allowed ?? /$^/, " "))))
        add(page, lineOf(page, token) + offset, "glossary", `"${word}" is listed as Do not use; write "${term}"`)
      }
    }
  }
}

function prose(token: Token): string {
  return (token.children ?? []).filter((child) => child.type === "text").map((child) => child.content).join(" ")
}

function folders(site: Site, add: (page: Page | string, line: number, rule: string, message: string) => void): void {
  const ids = new Map(site.folders.map((folder) => [folder.id, folder]))
  for (const folder of site.folders) {
    const where = folder.path ? `${folder.path}/` : ""
    if (!folder.stage) add(`${where}STATUS.md`, 1, "stage", `${folder.path || "plans root"} has no stage file (BRAINSTORM, DRAFT, PLAN, ROADMAP or SPEC)`)
    if (folder.kind !== "milestone" && !folder.pages.some((page) => page.name === "STATUS.md")) {
      add(`${where}STATUS.md`, 1, "stage", `${folder.path || "plans root"} needs STATUS.md`)
    }
    const tasks = folder.pages.find((page) => page.name === "TASKS.md")
    if (tasks && folder.children.some((child) => child.kind === "milestone")) {
      add(tasks, 1, "stage", "a folder with milestones keeps tasks only in milestone TASKS.md")
    }
    if (tasks && folder.kind === "root" && folder.children.some((child) => child.kind === "release")) {
      add(tasks, 1, "stage", "a roadmap root keeps tasks only in its releases")
    }
    for (const dependency of folder.dependsOn) {
      const target = ids.get(dependency)
      const card = folder.pages.find((page) => page.name === (folder.kind === "milestone" ? "SPEC.md" : "STATUS.md"))
      if (!target || target === folder) add(card ?? where, 1, "depends-on", `depends_on ${dependency} names no release or milestone`)
    }
  }
  const visiting = new Set<Folder>()
  const done = new Set<Folder>()
  const visit = (folder: Folder, trail: string[]): void => {
    if (done.has(folder)) return
    if (visiting.has(folder)) {
      const card = folder.pages.find((page) => page.name === "STATUS.md" || page.name === "SPEC.md")
      add(card ?? folder.path, 1, "depends-on", `dependency cycle: ${[...trail, folder.id].join(" → ")}`)
      return
    }
    visiting.add(folder)
    for (const dependency of folder.dependsOn) {
      const target = ids.get(dependency)
      if (target && target !== folder) visit(target, [...trail, folder.id])
    }
    visiting.delete(folder)
    done.add(folder)
  }
  for (const folder of site.folders) visit(folder, [])
}

function agents(site: Site, add: (page: Page | string, line: number, rule: string, message: string) => void): void {
  const page = site.pages.find((candidate) => candidate.path === "AGENTS.md")
  if (!page) { add("AGENTS.md", 1, "agents-rules", "plans root needs AGENTS.md; copy templates/AGENTS.md from the roadmap-creation skill"); return }
  // The version lives in frontmatter, so the rendered page shows no marker text.
  const standard = page.front["roadmap_standard"]
  if (standard === undefined) add(page, 1, "agents-rules", `add frontmatter roadmap_standard: ${STANDARD_VERSION} and the rules from templates/AGENTS.md`)
  else if (standard !== STANDARD_VERSION) add(page, 1, "agents-rules", `AGENTS.md follows standard ${show(standard)}; update it to standard ${STANDARD_VERSION} from templates/AGENTS.md`)
}

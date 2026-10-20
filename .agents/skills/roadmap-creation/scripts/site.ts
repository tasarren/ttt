// Load a plans folder into one site model: folders, pages, IDs, glossary, stages and links.
// Every later step (validate, render, serve, check) reads this model and never re-reads the files.
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, posix, relative, sep } from "node:path"
import MarkdownIt from "markdown-it"
import type { Token } from "markdown-it"
import { parse as parseYaml } from "yaml"

// Increase when a project's plans AGENTS.md must change to match the skill.
export const STANDARD_VERSION = 1

export const Status = ["draft", "proposed", "approved", "in-progress", "blocked", "done", "superseded", "rejected"] as const
export type Status = typeof Status[number]

export const Stage = ["brainstorm", "draft", "planning", "decomposition", "tasks", "implementing", "accepted"] as const
export type Stage = typeof Stage[number]

export const PageType = [
  "architecture", "protocol", "research", "contract", "inventory",
  "review", "history", "proposal", "vision", "workflows",
] as const
export type PageType = typeof PageType[number]

export const CoreFile = [
  "AGENTS.md", "STATUS.md", "BRAINSTORM.md", "ROADMAP.md", "GLOSSARY.md", "DRAFT.md", "PLAN.md",
  "SPEC.md", "DECISIONS.md", "TASKS.md", "ACCEPTANCE.md", "READINESS.md",
] as const

export const FolderKind = ["root", "release", "plan", "milestone"] as const
export type FolderKind = typeof FolderKind[number]

const lifecycle: readonly Status[] = ["draft", "proposed", "approved", "in-progress", "blocked", "done", "superseded"]
const ledger: readonly Status[] = ["draft", "proposed", "approved", "superseded", "rejected"]
const evidence: readonly Status[] = ["draft", "proposed", "approved", "superseded"]

export interface Prefix { code: string, meaning: string, statuses: readonly Status[] }

export const CORE_PREFIXES: readonly Prefix[] = [
  { code: "REQ", meaning: "Requirement", statuses: ledger },
  { code: "DEC", meaning: "Decision", statuses: ledger },
  { code: "QST", meaning: "Open question", statuses: ledger },
  { code: "WFL", meaning: "Workflow", statuses: evidence },
  { code: "FND", meaning: "Finding", statuses: evidence },
  { code: "RISK", meaning: "Risk", statuses: evidence },
  { code: "GATE", meaning: "Gate", statuses: lifecycle },
  { code: "TASK", meaning: "Task", statuses: lifecycle },
  { code: "ACC", meaning: "Acceptance case", statuses: ["draft", "proposed", "approved", "blocked", "done"] },
]
export const MILESTONE_PREFIX: Prefix = { code: "M", meaning: "Milestone", statuses: lifecycle }

export interface Problem { file: string, line: number, rule: string, message: string }
export interface Heading { level: number, text: string, id: string, line: number }
export interface Link { href: string, line: number }
export interface Callout { kind: string, text: string, line: number }

export interface Page {
  path: string // relative to the plans root, "/" separators
  file: string
  folder: Folder
  name: string
  title: string
  front: Record<string, unknown>
  frontEnd: number // the body starts after this many lines
  status: Status | undefined
  type: PageType | undefined
  tokens: Token[]
  headings: Heading[]
  links: Link[]
  callouts: Callout[]
  lines: number
  updated: string
}

export interface Definition {
  id: string
  prefix: string
  title: string
  page: Page
  anchor: string
  line: number
  status: Status | undefined
  oldId: string | undefined
  supersededBy: string | undefined
}

export interface Reference { id: string, page: Page, line: number }

export interface Folder {
  path: string // "" for the root
  dir: string
  kind: FolderKind
  id: string // "" for the root, "v0.2.1", "M04" or the plan folder name
  title: string
  status: Status | undefined
  outcome: string | undefined
  dependsOn: string[]
  parent: Folder | undefined
  children: Folder[]
  pages: Page[]
  stage: Stage | undefined
  tasks: { total: number, done: number, started: number }
  cases: { total: number, done: number }
}

export interface GlossaryTerm { term: string, meaning: string, avoid: string[], anchor: string }

export interface Site {
  root: string
  project: string
  theme: string | undefined
  prefixes: Prefix[]
  folders: Folder[]
  pages: Page[]
  definitions: Map<string, Definition>
  duplicates: Definition[]
  references: Reference[]
  glossary: GlossaryTerm[]
  backlinks: Map<string, Set<string>>
  problems: Problem[]
}

const RELEASE = /^v\d+(?:\.\d+)*$/
const MILESTONE = /^M(\d{2,})-[a-z0-9-]+$/
const SKIP = new Set(["node_modules", ".site", ".git"])

export const markdown = new MarkdownIt({ html: false, linkify: true })

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").trim().replace(/\s/g, "-")
}

export function isStatus(value: unknown): value is Status {
  return Status.includes(value as Status)
}

export function show(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

// markdown-it maps table cells to their row; other inline tokens carry their own map.
export function lineOf(page: Page, token: Token): number {
  return (token.map?.[0] ?? 0) + page.frontEnd + 1
}

function withRowLines(tokens: Token[]): Token[] {
  let row: [number, number] | null = null
  for (const token of tokens) {
    if (token.type === "tr_open") row = token.map
    if (token.type === "inline" && !token.map && row) token.map = row
  }
  return tokens
}

function textOf(token: Token | undefined): string {
  return (token?.children ?? []).filter((child) => child.type === "text" || child.type === "code_inline")
    .map((child) => child.content).join("")
}

// Text without code spans: an ID or a forbidden word inside code is never prose.
function proseOf(token: Token | undefined): string {
  return (token?.children ?? []).filter((child) => child.type === "text").map((child) => child.content).join("")
}

export function frontmatter(text: string): { data: Record<string, unknown>, end: number, error: string | undefined } {
  if (!text.startsWith("---\n")) return { data: {}, end: 0, error: undefined }
  const close = text.indexOf("\n---\n", 3)
  if (close < 0) return { data: {}, end: 0, error: "frontmatter has no closing ---" }
  const end = text.slice(0, close + 5).split("\n").length - 1
  try {
    const data: unknown = parseYaml(text.slice(4, close))
    if (data === null || data === undefined) return { data: {}, end, error: undefined }
    if (typeof data !== "object" || Array.isArray(data)) return { data: {}, end, error: "frontmatter must be a YAML mapping" }
    return { data: data as Record<string, unknown>, end, error: undefined }
  } catch(error) {
    return { data: {}, end, error: (error as Error).message.split("\n")[0] ?? "invalid YAML" }
  }
}

// Resolve a relative link against the page path. A result starting with "../" leaves the plans root.
export function resolveLink(from: string, href: string): { path: string, hash: string } {
  const at = href.indexOf("#")
  const target = at < 0 ? href : href.slice(0, at)
  const hash = at < 0 ? "" : decodeURIComponent(href.slice(at + 1))
  const path = target === "" ? from : posix.normalize(posix.join(posix.dirname(from), decodeURIComponent(target)))
  return { path, hash }
}

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return undefined
  }
}

function gitDates(root: string, top: string | undefined): Map<string, string> {
  const dates = new Map<string, string>()
  if (!top) return dates
  // ponytail: one git log walk for every file. Ceiling is a very long history; add --since if slow.
  const log = git(root, ["log", "--format=%x00%cs", "--name-only", "--", "."]) ?? ""
  let date = ""
  for (const line of log.split("\n")) {
    if (line.startsWith("\0")) date = line.slice(1)
    else if (line && !dates.has(join(top, line))) dates.set(join(top, line), date)
  }
  return dates
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full)
  }
}

function isFile(file: string): boolean {
  try { return statSync(file).isFile() } catch { return false }
}

function newFolder(root: string, dir: string, kind: FolderKind, parent: Folder | undefined): Folder {
  const name = basename(dir)
  return {
    path: relative(root, dir).split(sep).join("/"), dir, kind,
    id: kind === "milestone" ? `M${MILESTONE.exec(name)![1]!}` : kind === "root" ? "" : name,
    title: name, status: undefined, outcome: undefined, dependsOn: [], parent, children: [], pages: [],
    stage: undefined, tasks: { total: 0, done: 0, started: 0 }, cases: { total: 0, done: 0 },
  }
}

function kindOf(dir: string, parent: Folder): FolderKind | undefined {
  const name = basename(dir)
  if (parent.kind === "release" || parent.kind === "plan") {
    if (basename(dirname(dir)) === "milestones" && MILESTONE.test(name)) return "milestone"
  }
  if (parent.kind === "root" && RELEASE.test(name)) return "release"
  if (parent.kind === "root" && isFile(join(dir, "STATUS.md"))) return "plan"
  return undefined
}

function readPage(site: Site, folder: Folder, file: string, updated: string): Page {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n")
  const path = relative(site.root, file).split(sep).join("/")
  const { data, end, error } = frontmatter(text)
  if (error) site.problems.push({ file: path, line: 1, rule: "frontmatter", message: error })
  const tokens = withRowLines(markdown.parse(text.split("\n").slice(end).join("\n"), {}))
  const page: Page = {
    path, file, folder, name: basename(file), title: "", front: data, frontEnd: end,
    status: undefined, type: undefined, tokens, headings: [], links: [], callouts: [],
    lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0), updated,
  }
  const used = new Map<string, number>()
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.type === "heading_open") {
      const heading = textOf(tokens[i + 1])
      const base = slug(heading)
      const count = used.get(base) ?? 0
      used.set(base, count + 1)
      const id = count === 0 ? base : `${base}-${count}`
      token.attrSet("id", id)
      page.headings.push({ level: Number(token.tag.slice(1)), text: heading, id, line: lineOf(page, token) })
    }
    if (token.type === "blockquote_open" && tokens[i + 2]?.type === "inline") {
      const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.exec(tokens[i + 2]!.content)
      if (match) page.callouts.push({ kind: match[1]!, text: tokens[i + 2]!.content.slice(match[0].length).trim(), line: lineOf(page, token) })
    }
    for (const child of token.children ?? []) {
      const href = child.type === "link_open" ? child.attrGet("href") : null
      if (typeof href === "string") page.links.push({ href, line: lineOf(page, token) })
    }
  }
  page.title = typeof data["title"] === "string" ? data["title"] : page.headings.find((h) => h.level === 1)?.text ?? page.name
  if (data["status"] !== undefined) {
    if (isStatus(data["status"])) page.status = data["status"]
    else site.problems.push({ file: path, line: 1, rule: "status", message: `unknown status "${show(data["status"])}"; use one of ${Status.join(", ")}` })
  }
  if (data["type"] !== undefined) {
    if (PageType.includes(data["type"] as PageType)) page.type = data["type"] as PageType
    else site.problems.push({ file: path, line: 1, rule: "page-type", message: `unknown type "${show(data["type"])}"; use one of ${PageType.join(", ")}` })
  }
  return page
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value.map(show) : [show(value)]
}

function applyCard(site: Site, folder: Folder): void {
  const card = folder.pages.find((page) => page.name === (folder.kind === "milestone" ? "SPEC.md" : "STATUS.md"))
  if (!card) return
  const front = card.front
  if (typeof front["title"] === "string") folder.title = front["title"]
  if (typeof front["outcome"] === "string") folder.outcome = front["outcome"]
  folder.dependsOn = stringList(front["depends_on"])
  if (folder.kind !== "milestone") folder.status = card.status
  if (folder.kind !== "root") return
  if (typeof front["project"] === "string") site.project = front["project"]
  if (typeof front["theme"] === "string") site.theme = join(folder.dir, front["theme"])
  const extra = front["prefixes"]
  if (extra === undefined || extra === null) return
  if (typeof extra !== "object" || Array.isArray(extra)) {
    site.problems.push({ file: card.path, line: 1, rule: "frontmatter", message: "prefixes must map CODE to meaning" })
    return
  }
  for (const [code, meaning] of Object.entries(extra)) {
    if (!/^[A-Z]{2,5}$/.test(code) || code === "M") {
      site.problems.push({ file: card.path, line: 1, rule: "frontmatter", message: `prefix "${code}" must be 2 to 5 capital letters` })
    } else if (!site.prefixes.some((prefix) => prefix.code === code)) {
      site.prefixes.push({ code, meaning: show(meaning), statuses: evidence })
    }
  }
}

// Declared prefix, hyphen, 2+ digits; or a milestone M plus 2+ digits.
export function idPattern(site: Site): RegExp {
  const codes = site.prefixes.map((prefix) => prefix.code).join("|")
  return new RegExp(`(?<![\\w-])(?:(${codes})-\\d{2,}|M\\d{2,})(?![\\w-])`, "g")
}

// Something that looks like an ID in a definition position but breaks the format (D01, F1, XYZ-01, M4).
const MALFORMED_HEADING = /^[A-Z]{1,5}-?\d{1,3}(?=\s*(?:$|[—–:]|-\s))/
const MALFORMED_CELL = /^[A-Z]{1,5}-?\d{1,3}$/

function tableHeader(tokens: Token[], index: number): string[] {
  let start = index
  while (start > 0 && tokens[start]!.type !== "table_open") start--
  const header: string[] = []
  for (let j = start; j < tokens.length && tokens[j]!.type !== "thead_close"; j++) {
    if (tokens[j]!.type === "inline") header.push(tokens[j]!.content.trim().toLowerCase())
  }
  return header
}

function rowCells(tokens: Token[], index: number): string[] {
  const cells: string[] = []
  for (let j = index; j < tokens.length && tokens[j]!.type !== "tr_close"; j++) {
    if (tokens[j]!.type === "inline") cells.push(tokens[j]!.content.trim())
  }
  return cells
}

function collectIds(site: Site, page: Page, pattern: RegExp): void {
  const whole = new RegExp(`^${pattern.source}$`)
  const start = new RegExp(`^${pattern.source}`)
  const tokens = page.tokens
  let quote = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.type === "blockquote_open") quote++
    if (token.type === "blockquote_close") quote--
    if (token.type !== "inline") continue
    const line = lineOf(page, token)
    const text = proseOf(token).trim()
    // A linked ID points somewhere else, so it is a reference even in a definition position.
    const linked = token.children?.some((child) => child.type === "link_open") ?? false
    const heading = tokens[i - 1]?.type === "heading_open" && !linked
    const firstCell = tokens[i - 1]?.type === "td_open" && tokens[i - 2]?.type === "tr_open" && !linked
    const invalidStatus = (word: string | undefined): Status | undefined => {
      if (word === undefined || word === "" || isStatus(word)) return word as Status | undefined
      site.problems.push({ file: page.path, line, rule: "status", message: `unknown status "${word}"; use one of ${Status.join(", ")}` })
      return undefined
    }
    if (quote === 0 && heading) {
      const id = start.exec(text)?.[0]
      if (id && id[0] !== "M") {
        const fields: Record<string, string> = {}
        // A heading definition reads "Status:", "Old ID:" and "Superseded by:" from the first block below it,
        // a paragraph or a bullet list.
        const block = tokens[i + 2]?.type
        const close = block === "bullet_list_open" ? "bullet_list_close" : "paragraph_close"
        for (let j = i + 3; block && (block === "paragraph_open" || block === "bullet_list_open") && j < tokens.length && tokens[j]!.type !== close; j++) {
          if (tokens[j]!.type !== "inline") continue
          for (const raw of tokens[j]!.content.split("\n")) {
            const field = /^(Status|Old ID|Superseded by):\s*`?([^`\s]+)/i.exec(raw.replace(/[*_]/g, "").trim())
            if (field) fields[field[1]!.toLowerCase()] ??= field[2]!
          }
        }
        markDefinition(token, id)
        define(site, {
          id, prefix: id.split("-")[0]!, title: text.slice(id.length).replace(/^\s*[—–:-]\s*/, "").trim(), page,
          anchor: String(tokens[i - 1]!.attrGet("id")), line, status: invalidStatus(fields["status"]),
          oldId: fields["old id"], supersededBy: fields["superseded by"],
        })
      } else if (!id && MALFORMED_HEADING.test(text)) {
        site.problems.push({ file: page.path, line, rule: "id-format", message: `"${MALFORMED_HEADING.exec(text)![0]}" is not a declared prefix with a hyphen and 2 or more digits` })
      }
    }
    if (quote === 0 && firstCell) {
      if (whole.test(text) && text[0] !== "M") {
        const header = tableHeader(tokens, i)
        const cells = rowCells(tokens, i)
        const column = (name: string): string | undefined => {
          const at = header.indexOf(name)
          return at > 0 ? cells[at]?.replace(/[`*]/g, "").trim() || undefined : undefined
        }
        const anchor = slug(text)
        for (let j = i; j >= 0; j--) if (tokens[j]!.type === "tr_open") { tokens[j]!.attrSet("id", anchor); break }
        markDefinition(token, text)
        define(site, {
          id: text, prefix: text.split("-")[0]!, title: cells.slice(1).find((cell) => cell && !isStatus(cell)) ?? "",
          page, anchor, line, status: invalidStatus(column("status")),
          oldId: column("old id"), supersededBy: column("superseded by"),
        })
      } else if (!whole.test(text) && MALFORMED_CELL.test(text)) {
        site.problems.push({ file: page.path, line, rule: "id-format", message: `"${text}" is not a declared prefix with a hyphen and 2 or more digits` })
      }
    }
    let link = 0
    for (const child of token.children ?? []) {
      if (child.type === "link_open") link++
      if (child.type === "link_close") link--
      if (child.type !== "text" || link > 0) continue
      const defines = (child.meta as { defines?: string } | null)?.defines
      for (const match of child.content.matchAll(pattern)) {
        if (match[0] !== defines) site.references.push({ id: match[0], page, line })
      }
    }
  }
}

// The renderer must not link a definition to itself.
function markDefinition(inline: Token, id: string): void {
  for (const child of inline.children ?? []) {
    if (child.type === "text") child.meta = { defines: id }
  }
}

function define(site: Site, definition: Definition): void {
  if (site.definitions.has(definition.id)) site.duplicates.push(definition)
  else site.definitions.set(definition.id, definition)
}

function collectGlossary(site: Site): void {
  const page = site.pages.find((candidate) => candidate.path === "GLOSSARY.md")
  if (!page) return
  const tokens = page.tokens
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.type !== "tr_open" || tokens[i + 1]?.type !== "td_open") continue
    const [term, meaning, avoid] = rowCells(tokens, i).map((cell) => cell.replace(/[*_`]/g, "").trim())
    if (!term) continue
    const anchor = slug(term)
    tokens[i]!.attrSet("id", anchor)
    site.glossary.push({
      term, meaning: meaning ?? "", anchor,
      avoid: (avoid ?? "").split(/[,;]/).map((word) => word.trim()).filter((word) => word && word !== "—" && word !== "-"),
    })
  }
}

function countWork(site: Site): void {
  for (const definition of site.definitions.values()) {
    const folder = definition.page.folder
    if (definition.prefix === "TASK") {
      folder.tasks.total++
      if (definition.status === "done") folder.tasks.done++
      if (definition.status === "in-progress" || definition.status === "done") folder.tasks.started++
    }
    if (definition.prefix === "ACC") {
      folder.cases.total++
      if (definition.status === "done") folder.cases.done++
    }
  }
  const sum = (folder: Folder): void => {
    for (const child of folder.children) {
      sum(child)
      if (child.kind === "plan") continue // standalone plans stay out of their parent's progress
      folder.tasks.total += child.tasks.total
      folder.tasks.done += child.tasks.done
      folder.tasks.started += child.tasks.started
      folder.cases.total += child.cases.total
      folder.cases.done += child.cases.done
    }
  }
  sum(site.folders[0]!)
}

// Stage order from BRAINSTORM diagram D5: test from the last stage to the first.
export function deriveStage(folder: Folder): Stage | undefined {
  const has = (name: string): boolean => folder.pages.some((page) => page.name === name)
  const parts = folder.children.filter((child) => child.kind !== "plan")
  if (folder.kind === "root" && parts.length > 0) {
    // A roadmap is accepted when every release is; a root without releases is a single plan.
    if (parts.every((child) => child.stage === "accepted")) return "accepted"
  } else if (folder.kind === "milestone") {
    if (folder.tasks.total > 0 && folder.tasks.done === folder.tasks.total) return "accepted"
  } else {
    const readiness = folder.pages.find((page) => page.name === "READINESS.md")
    const accepted = readiness?.tokens.some((token) => token.type === "inline" && /^\W*Verdict\W*\s*accepted\b/im.test(token.content))
    if (folder.cases.total > 0 && folder.cases.done === folder.cases.total && accepted) return "accepted"
  }
  if (folder.tasks.started > 0) return "implementing"
  if (folder.tasks.total > 0) return "tasks"
  if (parts.length > 0) return "decomposition"
  const planned = folder.kind === "root" ? has("ROADMAP.md") || has("PLAN.md") : has(folder.kind === "milestone" ? "SPEC.md" : "PLAN.md")
  if (planned) return "planning"
  if (has("DRAFT.md")) return "draft"
  if (has("BRAINSTORM.md")) return "brainstorm"
  return undefined
}

function milestoneStatus(folder: Folder): Status | undefined {
  const { total, done, started } = folder.tasks
  if (total === 0) return undefined
  if (done === total) return "done"
  if (folder.pages.some((page) => page.callouts.some((callout) => callout.kind === "CAUTION"))) return "blocked"
  return started > 0 ? "in-progress" : "approved"
}

export function loadSite(root: string): Site {
  const top = git(root, ["rev-parse", "--show-toplevel"])?.trim()
  const site: Site = {
    root, project: basename(top ?? root), theme: undefined, prefixes: [...CORE_PREFIXES], folders: [], pages: [],
    definitions: new Map(), duplicates: [], references: [], glossary: [], backlinks: new Map(), problems: [],
  }
  const files: string[] = []
  walk(root, files)
  files.sort()
  const dates = gitDates(root, top)
  const rootFolder = newFolder(root, root, "root", undefined)
  site.folders.push(rootFolder)
  const byDir = new Map<string, Folder>([[root, rootFolder]])
  const owner = (dir: string): Folder => {
    const known = byDir.get(dir)
    if (known) return known
    const parent = owner(dirname(dir))
    const kind = kindOf(dir, parent)
    const folder = kind ? newFolder(root, dir, kind, parent) : parent
    if (kind) {
      parent.children.push(folder)
      site.folders.push(folder)
    }
    byDir.set(dir, folder)
    return folder
  }
  for (const file of files) {
    const folder = owner(dirname(file))
    const page = readPage(site, folder, file, dates.get(file) ?? statSync(file).mtime.toISOString().slice(0, 10))
    folder.pages.push(page)
    site.pages.push(page)
  }
  for (const folder of site.folders) applyCard(site, folder)
  for (const folder of site.folders) {
    if (folder.kind !== "milestone") continue
    const card = folder.pages.find((page) => page.name === "SPEC.md") ?? folder.pages[0]
    if (card) define(site, { id: folder.id, prefix: "M", title: folder.title, page: card, anchor: "", line: 1, status: undefined, oldId: undefined, supersededBy: undefined })
  }
  const pattern = idPattern(site)
  for (const page of site.pages) collectIds(site, page, pattern)
  collectGlossary(site)
  countWork(site)
  // Children before parents, because a root's stage reads its releases' stages.
  for (const folder of [...site.folders].reverse()) {
    folder.stage = deriveStage(folder)
    if (folder.kind === "milestone") folder.status = milestoneStatus(folder)
  }
  for (const page of site.pages) {
    for (const link of page.links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link.href) || link.href.startsWith("#")) continue
      const { path } = resolveLink(page.path, link.href)
      if (!site.backlinks.has(path)) site.backlinks.set(path, new Set())
      site.backlinks.get(path)!.add(page.path)
    }
  }
  return site
}

export function prefixOf(site: Site, code: string): Prefix | undefined {
  return code === "M" ? MILESTONE_PREFIX : site.prefixes.find((prefix) => prefix.code === code)
}

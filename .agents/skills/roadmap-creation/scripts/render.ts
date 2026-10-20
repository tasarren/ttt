// Render the site model to HTML pages, CSS, the browser script, Mermaid and a search index.
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, posix, relative } from "node:path"
import MarkdownIt from "markdown-it"
import type { Env } from "markdown-it"
import { idPattern, markdown, resolveLink, Stage, STANDARD_VERSION } from "./site.ts"
import type { Definition, Folder, Page, Problem, Site, Status } from "./site.ts"

export const SKILL_DIR = join(import.meta.dirname, "..")
const require = createRequire(join(SKILL_DIR, "package.json"))
const escape = markdown.utils.escapeHtml

export interface Output { path: string, content: string | Buffer }

// One generated page per entry: its URL path, title and HTML body.
interface View { path: string, title: string, page: Page | undefined, folder: Folder | undefined, body: string }

const STAGE_LABEL: Record<Stage, string> = {
  brainstorm: "Brainstorm", draft: "Draft", planning: "Planning", decomposition: "Decomposition",
  tasks: "Tasks", implementing: "Implementing", accepted: "Accepted",
}

export function htmlPath(path: string): string {
  return path.replace(/\.md$/, ".html")
}

function href(from: string, to: string): string {
  const target = posix.relative(posix.dirname(from), to)
  return target === "" ? posix.basename(to) : target
}

function badge(status: Status | undefined): string {
  return status ? `<span class="badge" data-status="${status}">${status}</span>` : ""
}

function stageBar(stage: Stage | undefined): string {
  if (!stage) return ""
  const at = Stage.indexOf(stage)
  const steps = Stage.map((_name, index) => `<li class="${index <= at ? "on" : ""}"></li>`).join("")
  const tip = Stage.map((name, index) => `${index < at ? "✓" : index === at ? "●" : "○"} ${STAGE_LABEL[name]}`).join("\n")
  return `<span class="stage" tabindex="0" role="img" aria-label="Stage ${at + 1} of ${Stage.length}: ${STAGE_LABEL[stage]}" data-tip-kind="Stage" data-tip-title="${STAGE_LABEL[stage]}" data-tip-body="${escape(tip)}"><ol aria-hidden="true">${steps}</ol>${STAGE_LABEL[stage]}</span>`
}

function counters(folder: Folder): string {
  const parts: string[] = []
  if (folder.tasks.total) parts.push(`${folder.tasks.done}/${folder.tasks.total} tasks done`)
  if (folder.cases.total) parts.push(`${folder.cases.done}/${folder.cases.total} acceptance cases passed`)
  return parts.length ? `<p class="counters">${parts.join(" · ")}</p>` : ""
}

function folderHome(folder: Folder): string {
  const card = folder.pages.find((page) => page.name === (folder.kind === "milestone" ? "SPEC.md" : "STATUS.md")) ?? folder.pages[0]
  return card ? htmlPath(card.path) : "index.html"
}

// Per-page render state, passed to the renderer rules through markdown-it's env.
interface RenderEnv extends Env {
  site: Site
  page: Page
  from: string
  ids: RegExp
  terms: RegExp | undefined
  seenTerms: Set<string>
  insideLink: number
}

const CALLOUT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/

// A separate instance owns the custom rules, so the parsing instance in site.ts stays unchanged.
const renderer = new MarkdownIt({ html: false, linkify: true }).renderer
const rules = renderer.rules
// renderMarkdown is the only caller and always passes a RenderEnv.
const state = (env: Env | undefined): RenderEnv => env as RenderEnv

rules["text"] = (tokens, index, _options, raw) => {
  const env = state(raw)
  const token = tokens[index]!
  if (env.insideLink) return escape(token.content)
  const defines = (token.meta as { defines?: string } | null)?.defines
  let html = escape(token.content).replace(env.ids, (id) => {
    const definition = env.site.definitions.get(id)
    return definition && id !== defines ? idLink(env.site, definition, env.from) : id
  })
  if (env.terms) {
    // Hover definition on the first use of each term per page. Text inside an ID link stays unchanged.
    const terms = env.terms
    html = html.split(/(<a [^>]*>.*?<\/a>)/).map((part) => part.startsWith("<a ") ? part : part.replace(terms, (word) => {
      const term = env.site.glossary.find((candidate) => candidate.term.toLowerCase() === word.toLowerCase())
      if (!term || env.seenTerms.has(term.term)) return word
      env.seenTerms.add(term.term)
      return `<a class="term" href="${href(env.from, "GLOSSARY.html")}#${term.anchor}" data-tip-kind="Glossary" data-tip-title="${escape(term.term)}" data-tip-body="${escape(term.meaning)}">${word}</a>`
    })).join("")
  }
  return html
}

rules["link_open"] = (tokens, index, options, raw, self) => {
  const env = state(raw)
  env.insideLink++
  const token = tokens[index]!
  const link = String(token.attrGet("href") ?? "")
  if (link && !/^[a-z][a-z0-9+.-]*:/i.test(link) && !link.startsWith("#")) {
    const { path, hash } = resolveLink(env.page.path, link)
    token.attrSet("href", `${href(env.from, path.endsWith(".md") ? htmlPath(path) : path)}${hash ? `#${encodeURIComponent(hash)}` : ""}`)
  }
  if (/^https?:/i.test(link)) {
    token.attrSet("rel", "noopener noreferrer")
    token.attrSet("target", "_blank")
  }
  return self.renderToken(tokens, index, options)
}

rules["link_close"] = (tokens, index, options, raw, self) => {
  state(raw).insideLink--
  return self.renderToken(tokens, index, options)
}

rules["fence"] = (tokens, index) => {
  const token = tokens[index]!
  const lang = token.info.trim().split(/\s/)[0] ?? ""
  if (lang === "mermaid") return diagram(token.content, "")
  return `<pre><code${lang ? ` class="language-${escape(lang)}"` : ""}>${escape(token.content)}</code></pre>\n`
}

rules["blockquote_open"] = (tokens, index) => {
  const inline = tokens[index + 2]
  const match = inline?.type === "inline" ? CALLOUT.exec(inline.content) : null
  if (!match || !inline) return "<blockquote>\n"
  // Remove the marker from the first text child so it does not render.
  const first = inline.children?.find((child) => child.type === "text")
  if (first) first.content = first.content.replace(CALLOUT, "")
  const kind = match[1]!
  return `<blockquote class="callout" data-kind="${kind.toLowerCase()}"><p class="callout-title">${kind.charAt(0)}${kind.slice(1).toLowerCase()}</p>\n`
}

rules["table_open"] = () => "<div class=\"table\"><table>\n"
rules["table_close"] = () => "</table></div>\n"

function diagram(source: string, label: string): string {
  return `<figure class="diagram"><pre class="mermaid-source">${escape(source)}</pre><div class="mermaid-target" role="img"${label ? ` aria-label="${escape(label)}"` : ""}></div><button type="button" class="expand">Open full size</button></figure>\n`
}

function renderMarkdown(site: Site, page: Page, from: string): string {
  const names = site.glossary.map((term) => term.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length)
  const env: RenderEnv = {
    site, page, from, ids: idPattern(site), seenTerms: new Set(), insideLink: 0,
    terms: names.length && page.path !== "GLOSSARY.md" ? new RegExp(`\\b(${names.join("|")})\\b`, "gi") : undefined,
  }
  return renderer.render(page.tokens, markdown.options, env)
}

// Each ID link carries its tooltip data; client.js renders one shared tooltip from it.
function idLink(site: Site, definition: Definition, from: string): string {
  const target = definition.prefix === "M" ? folderHome(definition.page.folder) : `${htmlPath(definition.page.path)}#${definition.anchor}`
  const [path, hash] = target.split("#")
  const kind = definition.prefix === "M" ? "Milestone" : site.prefixes.find((prefix) => prefix.code === definition.prefix)?.meaning ?? definition.prefix
  const status = definition.prefix === "M" ? definition.page.folder.status : definition.status
  const tip = [
    `data-tip-kind="${escape(`${kind} · ${definition.id}`)}"`,
    `data-tip-title="${escape(definition.title || definition.id)}"`,
    status ? `data-tip-status="${status}"` : "",
    `data-tip-meta="${escape(definition.oldId ? `${definition.page.path} · old ID ${definition.oldId}` : definition.page.path)}"`,
  ].filter(Boolean).join(" ")
  return `<a class="id" href="${href(from, path!)}${hash ? `#${hash}` : ""}" ${tip}>${definition.id}</a>`
}

function folderCard(folder: Folder, from: string): string {
  return `<article class="card">
<header><a href="${href(from, folderHome(folder))}"><strong>${escape(folder.id)}</strong> ${escape(folder.title === folder.id ? "" : folder.title)}</a>${badge(folder.status)}</header>
${folder.outcome ? `<p>${escape(folder.outcome)}</p>` : ""}
${stageBar(folder.stage)}
${counters(folder)}
${folder.dependsOn.length ? `<p class="depends">Depends on ${folder.dependsOn.map(escape).join(", ")}</p>` : ""}
</article>`
}

function dependencyGraph(folders: Folder[]): string {
  if (folders.length < 2) return ""
  const node = (folder: Folder): string => folder.id.replace(/[^\w]/g, "_")
  const lines = ["flowchart LR"]
  for (const folder of folders) {
    lines.push(`  ${node(folder)}["${folder.id} ${folder.title === folder.id ? "" : folder.title.replace(/"/g, "'")}"]:::${folder.status ?? "none"}`)
    for (const dependency of folder.dependsOn) {
      const target = folders.find((candidate) => candidate.id === dependency)
      if (target) lines.push(`  ${node(target)} --> ${node(folder)}`)
    }
  }
  return diagram(lines.join("\n"), "Release dependency graph")
}

function views(site: Site): View[] {
  const result: View[] = []
  const root = site.folders[0]!
  const releases = root.children.filter((child) => child.kind === "release")
  const plans = root.children.filter((child) => child.kind === "plan")

  for (const page of site.pages) {
    const path = htmlPath(page.path)
    const folder = page.folder
    const isCard = page.name === (folder.kind === "milestone" ? "SPEC.md" : "STATUS.md")
    const header = isCard && folder.kind !== "root" ? `${folderCard(folder, path)}${folder.children.length ? `<section class="cards">${folder.children.map((child) => folderCard(child, path)).join("")}</section>` : ""}` : ""
    // The folder card goes right after the page title, or first when the page has no title.
    const html = renderMarkdown(site, page, path)
    const titleEnd = html.startsWith("<h1") ? html.indexOf("</h1>") + 5 : 0
    result.push({ path, title: page.title, page, folder, body: html.slice(0, titleEnd) + header + html.slice(titleEnd) })
  }

  const home: string[] = [`<h1>${escape(site.project)}</h1>`, folderCard(root, "index.html").replace("<article class=\"card\">", "<article class=\"card wide\">")]
  if (releases.length) home.push("<h2 id=\"releases\">Releases</h2>", `<section class="cards">${releases.map((folder) => folderCard(folder, "index.html")).join("")}</section>`, dependencyGraph(releases))
  if (plans.length) home.push("<h2 id=\"plans\">Plans</h2>", `<section class="cards">${plans.map((folder) => folderCard(folder, "index.html")).join("")}</section>`)
  const open = openItems(site, "index.html")
  if (open) home.push("<h2 id=\"open-items\">Open items</h2>", open)
  result.push({ path: "index.html", title: site.project, page: undefined, folder: root, body: home.join("\n") })

  const ids = [...site.definitions.values()].filter((definition) => definition.prefix !== "M")
    .sort((a, b) => a.prefix.localeCompare(b.prefix) || a.id.localeCompare(b.id, "en", { numeric: true }))
  const rows = ids.map((definition) => {
    const referenced = [...new Set(site.references.filter((reference) => reference.id === definition.id).map((reference) => reference.page))]
    return `<tr id="${definition.id.toLowerCase()}"><td>${idLink(site, definition, "ids.html")}</td><td>${escape(site.prefixes.find((prefix) => prefix.code === definition.prefix)?.meaning ?? "")}</td><td>${escape(definition.title)}</td><td>${badge(definition.status)}</td><td>${escape(definition.oldId ?? "")}</td><td><a href="${htmlPath(definition.page.path)}">${escape(definition.page.path)}</a></td><td>${referenced.map((page) => `<a href="${htmlPath(page.path)}">${escape(page.path)}</a>`).join(", ")}</td></tr>`
  })
  result.push({
    path: "ids.html", title: "ID index", page: undefined, folder: undefined,
    body: `<h1>ID index</h1><p>${ids.length} IDs. Old IDs come from the "Old ID" field of each definition.</p><div class="table"><table><thead><tr><th>ID</th><th>Type</th><th>Title</th><th>Status</th><th>Old ID</th><th>Defined in</th><th>Referenced from</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`,
  })
  result.push({ path: "open.html", title: "Open items", page: undefined, folder: undefined, body: `<h1>Open items</h1>${open || "<p>No blocker or decision callouts.</p>"}` })
  const history = site.pages.filter((page) => page.type === "history").sort((a, b) => b.path.localeCompare(a.path))
  result.push({
    path: "history.html", title: "History", page: undefined, folder: undefined,
    body: `<h1>History</h1>${history.length ? `<ul>${history.map((page) => `<li><a href="${htmlPath(page.path)}">${escape(page.title)}</a> <span class="muted">${escape(page.path)}</span></li>`).join("")}</ul>` : "<p>No history pages yet.</p>"}`,
  })
  result.push({ path: "search.html", title: "Search", page: undefined, folder: undefined, body: "<h1>Search</h1><input type=\"search\" id=\"search-page\" aria-label=\"Search all pages\" placeholder=\"Search pages and IDs\"><ol id=\"search-results\"></ol>" })
  return result
}

function openItems(site: Site, from: string): string {
  const items = site.pages.flatMap((page) => page.callouts.filter((callout) => callout.kind === "CAUTION" || callout.kind === "IMPORTANT")
    .map((callout) => `<li data-kind="${callout.kind.toLowerCase()}"><strong>${callout.kind === "CAUTION" ? "Blocker" : "Decision needed"}</strong> <a href="${href(from, htmlPath(page.path))}">${escape(page.path)}:${callout.line}</a> — ${escape(callout.text)}</li>`))
  return items.length ? `<ul class="open-items">${items.join("")}</ul>` : ""
}

function sidebar(site: Site, from: string): string {
  const link = (path: string, label: string, extra = ""): string =>
    `<a href="${href(from, path)}"${path === from ? " aria-current=\"page\"" : ""}>${label}${extra}</a>`
  const root = site.folders[0]!
  const rootPages = root.pages.filter((page) => !page.type).map((page) => link(htmlPath(page.path), escape(page.name.replace(/\.md$/, ""))))
  const group = (folder: Folder): string => {
    const pages = folder.pages.filter((page) => !page.type).map((page) => link(htmlPath(page.path), escape(page.name.replace(/\.md$/, ""))))
    const extra = folder.pages.filter((page) => page.type).map((page) => link(htmlPath(page.path), escape(page.title), ` <span class="muted">${page.type!}</span>`))
    const children = folder.children.map(group)
    const open = from.startsWith(folder.path ? `${folder.path}/` : "") ? " open" : ""
    return `<details${open}><summary>${escape(folder.id)} ${badge(folder.status)}</summary>${[...pages, ...extra, ...children].join("")}</details>`
  }
  const rootExtra = root.pages.filter((page) => page.type && page.type !== "history").map((page) => link(htmlPath(page.path), escape(page.title), ` <span class="muted">${page.type!}</span>`))
  const releases = root.children.filter((child) => child.kind === "release").map(group)
  const plans = root.children.filter((child) => child.kind === "plan").map(group)
  return [
    link("index.html", "Home"), ...rootPages, ...rootExtra,
    releases.length ? `<p class="nav-title">Releases</p>${releases.join("")}` : "",
    plans.length ? `<p class="nav-title">Plans</p>${plans.join("")}` : "",
    "<p class=\"nav-title\">Generated</p>", link("ids.html", "ID index"), link("open.html", "Open items"), link("history.html", "History"), link("search.html", "Search"),
  ].join("")
}

function shell(site: Site, view: View, problems: Problem[], live: boolean): string {
  const from = view.path
  const page = view.page
  const toc = page ? page.headings.filter((heading) => heading.level === 2).map((heading) => `<a href="#${heading.id}">${escape(heading.text)}</a>`).join("") : ""
  const backlinks = page ? [...site.backlinks.get(page.path) ?? []].sort() : []
  const crumbs: string[] = []
  for (let folder = view.folder; folder && folder.kind !== "root"; folder = folder.parent) crumbs.unshift(`<a href="${href(from, folderHome(folder))}">${escape(folder.id)}</a>`)
  const siblings = view.folder?.parent?.children.filter((child) => child.kind === view.folder?.kind) ?? []
  const at = view.folder ? siblings.indexOf(view.folder) : -1
  const pager = page?.name === "STATUS.md" && at >= 0 ? [
    at > 0 ? `<a rel="prev" href="${href(from, folderHome(siblings[at - 1]!))}">← ${escape(siblings[at - 1]!.id)}</a>` : "",
    at < siblings.length - 1 ? `<a rel="next" href="${href(from, folderHome(siblings[at + 1]!))}">${escape(siblings[at + 1]!.id)} →</a>` : "",
  ].join("") : ""
  const banner = problems.length
    ? `<aside class="problems" role="status"><strong>${problems.length} check problems</strong><ul>${problems.slice(0, 20).map((problem) => `<li><code>${escape(problem.file)}:${problem.line}</code> ${escape(problem.rule)} — ${escape(problem.message)}</li>`).join("")}</ul></aside>`
    : ""
  const base = href(from, "index.html").replace(/index\.html$/, "")
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="roadmap-creation standard ${STANDARD_VERSION}">
<link rel="icon" href="data:,">
<title>${escape(view.title)} · ${escape(site.project)}</title>
<script>try{const t=localStorage.getItem("roadmap-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch{}</script>
<link rel="stylesheet" href="${base}assets/viewer.css">
<script type="module" src="${base}assets/client.js" data-base="${base}"${live ? " data-live" : ""}></script>
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header class="top">
<a class="brand" href="${href(from, "index.html")}">${escape(site.project)}</a>
<span class="crumbs">${crumbs.join(" / ")}</span>
<span class="top-status">${page ? badge(page.status) : ""}${view.folder && page?.name === "STATUS.md" ? stageBar(view.folder.stage) : ""}</span>
<input type="search" id="search" aria-label="Search pages and IDs" placeholder="Search">
<button type="button" id="theme" aria-pressed="true" aria-label="Dark theme">Dark</button>
</header>
${banner}
<div class="layout">
<nav class="side" aria-label="Pages">${sidebar(site, from)}</nav>
<main id="content" tabindex="-1">
${toc ? `<nav class="toc" aria-label="Sections">${toc}</nav>` : ""}
<article class="prose">${view.body}</article>
${pager ? `<nav class="pager" aria-label="Releases">${pager}</nav>` : ""}
<footer>${page ? `Last updated ${escape(page.updated)} · <code>${escape(page.path)}</code>` : "Generated page"}${backlinks.length ? `<p>Linked from: ${backlinks.map((path) => `<a href="${href(from, htmlPath(path))}">${escape(path)}</a>`).join(", ")}</p>` : ""}</footer>
</main>
</div>
<dialog id="full"><form method="dialog"><button>Close</button></form><div class="full-target"></div></dialog>
</body>
</html>
`
}

function searchIndex(site: Site): string {
  const entries = site.pages.map((page) => ({
    path: htmlPath(page.path), title: page.title,
    text: page.tokens.filter((token) => token.type === "inline").map((token) => token.content).join(" ").slice(0, 20000),
  }))
  const ids = [...site.definitions.values()].filter((definition) => definition.prefix !== "M").map((definition) => ({
    path: `${htmlPath(definition.page.path)}#${definition.anchor}`, title: `${definition.id} ${definition.title}`, text: definition.oldId ?? "",
  }))
  return JSON.stringify([...ids, ...entries])
}

// Tailwind compiles viewer.css plus the optional project theme. The theme is imported after the defaults.
export function compileCss(site: Site): string {
  const input = readFileSync(join(SKILL_DIR, "viewer", "viewer.css"), "utf8")
  const theme = site.theme && existsSync(site.theme) ? `\n@import "${site.theme.replace(/\\/g, "/")}";\n` : ""
  const cli = join(dirname(require.resolve("@tailwindcss/cli/package.json")), "dist", "index.mjs")
  // Tailwind resolves "tailwindcss" and plugins from the process folder, so run it inside the skill.
  return execFileSync(process.execPath, [cli, "-i", "-", "-o", "-", "--minify"], {
    cwd: join(SKILL_DIR, "viewer"), input: input + theme, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  })
}

function mermaidFiles(): Output[] {
  const dist = join(dirname(require.resolve("mermaid/package.json")), "dist")
  return [{ path: "assets/mermaid.esm.min.mjs", content: readFileSync(join(dist, "mermaid.esm.min.mjs")) }]
}

export function mermaidChunks(): string {
  return join(dirname(require.resolve("mermaid/package.json")), "dist", "chunks", "mermaid.esm.min")
}

export function renderSite(site: Site, problems: Problem[], options: { live: boolean, css: string }): Output[] {
  const outputs: Output[] = views(site).map((view) => ({ path: view.path, content: shell(site, view, problems, options.live) }))
  outputs.push({ path: "assets/viewer.css", content: options.css })
  outputs.push({ path: "assets/client.js", content: readFileSync(join(SKILL_DIR, "viewer", "client.js")) })
  outputs.push({ path: "assets/search-index.json", content: searchIndex(site) })
  outputs.push(...mermaidFiles())
  return outputs
}

export function writeSite(outputs: Output[], out: string): void {
  rmSync(out, { recursive: true, force: true })
  for (const output of outputs) {
    const file = join(out, output.path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, output.content)
  }
  // ponytail: Mermaid loads its diagram chunks on demand, so copy the whole chunk folder without source maps.
  cpSync(mermaidChunks(), join(out, "assets", "chunks", "mermaid.esm.min"), { recursive: true, filter: (source) => !source.endsWith(".map") })
}

export function relativeOut(root: string, out: string): string {
  return relative(root, out) || "."
}

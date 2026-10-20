// Browser script for the roadmap viewer: theme switch, Mermaid diagrams, full-size dialog, search, live reload.
// Plain JavaScript because browsers run it directly; the page loads it as a module.
const script = document.querySelector("script[data-base]")
// Module imports need an explicit relative path, so an empty base becomes "./".
const base = script?.dataset.base || "./"
const assets = new URL("./", import.meta.url).href
const root = document.documentElement

function storedTheme() {
  try { return localStorage.getItem("roadmap-theme") } catch { return null }
}

function setTheme(theme) {
  root.dataset.theme = theme
  try { localStorage.setItem("roadmap-theme", theme) } catch { /* storage blocked: keep the choice for this page only */ }
  const button = document.getElementById("theme")
  if (button) {
    button.textContent = theme === "dark" ? "Dark" : "Light"
    button.setAttribute("aria-pressed", String(theme === "dark"))
    button.setAttribute("aria-label", theme === "dark" ? "Dark theme, switch to light" : "Light theme, switch to dark")
  }
}

let mermaid
let renderCount = 0

// Status classes on generated dependency graphs use the badge colors.
function statusStyles(dark) {
  const colors = dark
    ? { draft: "#a1a1aa", proposed: "#93c5fd", approved: "#5eead4", "in-progress": "#fcd34d", blocked: "#fca5a5", done: "#86efac", superseded: "#71717a", rejected: "#71717a", none: "#a1a1aa" }
    : { draft: "#52525b", proposed: "#1d4ed8", approved: "#0f766e", "in-progress": "#b45309", blocked: "#b91c1c", done: "#15803d", superseded: "#71717a", rejected: "#71717a", none: "#52525b" }
  return Object.entries(colors).map(([name, color]) => `classDef ${name.replace("-", "_")} stroke:${color},stroke-width:2px,color:${dark ? "#f4f4f5" : "#18181b"}`).join("\n")
}

async function renderDiagrams() {
  const figures = [...document.querySelectorAll("figure.diagram")]
  if (figures.length === 0) return
  mermaid ??= (await import(`${assets}mermaid.esm.min.mjs`)).default
  const dark = root.dataset.theme !== "light"
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "neutral", suppressErrorRendering: true, fontFamily: "ui-sans-serif, system-ui, sans-serif" })
  let failures = 0
  for (const [index, figure] of figures.entries()) {
    let source = figure.querySelector(".mermaid-source").textContent
    if (figure.querySelector("[aria-label='Release dependency graph']")) {
      source = `${source.replace(/:::in-progress/g, ":::in_progress")}\n${statusStyles(dark)}`
    }
    const target = figure.querySelector(".mermaid-target")
    const label = target.getAttribute("aria-label") ?? labelFor(figure)
    target.setAttribute("aria-label", label)
    try {
      const { svg } = await mermaid.render(`diagram-${index}-${renderCount}`, source)
      target.innerHTML = svg
    } catch(error) {
      failures++
      target.innerHTML = ""
      const message = document.createElement("pre")
      message.className = "diagram-error"
      message.textContent = `Mermaid error: ${error?.message ?? String(error)}`
      target.append(message)
      // check reads this console error to fail on broken diagrams.
      // eslint-disable-next-line no-console
      console.error(`Mermaid error in diagram ${index + 1} (${label}): ${error?.message ?? error}`)
    }
  }
  renderCount++
  root.dataset.diagrams = failures ? "failed" : "ready"
}

// The nearest heading before a diagram names it for screen readers.
function labelFor(figure) {
  let node = figure
  while (node && node !== document.body) {
    let sibling = node.previousElementSibling
    while (sibling) {
      if (/^H[1-6]$/.test(sibling.tagName)) return `${sibling.textContent.trim()} diagram`
      sibling = sibling.previousElementSibling
    }
    node = node.parentElement
  }
  return `${document.title} diagram`
}

function setupDialog() {
  const dialog = document.getElementById("full")
  if (!dialog) return
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.(".expand")
    if (!button) return
    const svg = button.closest("figure").querySelector(".mermaid-target svg")
    if (!svg) return
    const target = dialog.querySelector(".full-target")
    target.replaceChildren(svg.cloneNode(true))
    dialog.showModal()
  })
}

let index
async function searchIndex() {
  index ??= await fetch(`${assets}search-index.json`).then((response) => response.json()).catch(() => [])
  return index
}

function matches(entries, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  return entries
    .map((entry) => {
      const title = entry.title.toLowerCase()
      const text = entry.text.toLowerCase()
      if (!words.every((word) => title.includes(word) || text.includes(word))) return undefined
      return { entry, score: words.filter((word) => title.includes(word)).length * 10 + (title.startsWith(words[0]) ? 5 : 0) }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, 30)
    .map(({ entry }) => entry)
}

function resultItem(entry) {
  const item = document.createElement("li")
  const link = document.createElement("a")
  link.href = `${base}${entry.path}`
  link.textContent = entry.title
  item.append(link)
  return item
}

function setupSearch() {
  const box = document.getElementById("search")
  const page = document.getElementById("search-page")
  const results = document.getElementById("search-results")
  if (page && results) {
    const run = async() => results.replaceChildren(...matches(await searchIndex(), page.value).map(resultItem))
    page.addEventListener("input", run)
    page.value = new URLSearchParams(location.search).get("q") ?? ""
    if (page.value) void run()
  }
  if (!box) return
  const popup = document.createElement("ul")
  popup.className = "search-popup"
  popup.hidden = true
  popup.setAttribute("aria-label", "Search results")
  box.after(popup)
  box.addEventListener("input", async() => {
    const found = matches(await searchIndex(), box.value).slice(0, 10)
    popup.replaceChildren(...found.map(resultItem))
    popup.hidden = found.length === 0
  })
  box.addEventListener("keydown", (event) => {
    if (event.key === "Enter") location.href = `${base}search.html?q=${encodeURIComponent(box.value)}`
    if (event.key === "Escape") popup.hidden = true
  })
  document.addEventListener("click", (event) => { if (!popup.contains(event.target) && event.target !== box) popup.hidden = true })
}

// One shared tooltip for IDs, glossary terms and stage bars. Triggers carry data-tip-* attributes.
// Shows on hover (after a short delay) and on keyboard focus; Escape hides it; it stays inside the viewport.
function setupTooltips() {
  const tip = document.createElement("div")
  tip.id = "tip"
  tip.setAttribute("role", "tooltip")
  tip.hidden = true
  document.body.append(tip)
  let current
  let timer

  const fill = (trigger) => {
    const { tipKind, tipTitle, tipBody, tipStatus, tipMeta } = trigger.dataset
    const parts = []
    if (tipKind) parts.push(Object.assign(document.createElement("p"), { className: "tip-kind", textContent: tipKind }))
    const title = Object.assign(document.createElement("p"), { className: "tip-title", textContent: tipTitle ?? "" })
    if (tipStatus) {
      const badge = Object.assign(document.createElement("span"), { className: "badge", textContent: tipStatus })
      badge.dataset.status = tipStatus
      title.append(" ", badge)
    }
    parts.push(title)
    if (tipBody) parts.push(Object.assign(document.createElement("p"), { className: "tip-body", textContent: tipBody }))
    if (tipMeta) parts.push(Object.assign(document.createElement("p"), { className: "tip-meta", textContent: tipMeta }))
    tip.replaceChildren(...parts)
  }

  const place = (trigger) => {
    const box = trigger.getBoundingClientRect()
    const margin = 8
    tip.style.left = "0px"
    tip.style.top = "0px"
    const width = tip.offsetWidth
    const height = tip.offsetHeight
    const left = Math.min(Math.max(margin, box.left + box.width / 2 - width / 2), innerWidth - width - margin)
    const below = box.bottom + margin + height <= innerHeight
    tip.dataset.side = below ? "below" : "above"
    tip.style.left = `${left + scrollX}px`
    tip.style.top = `${(below ? box.bottom + margin : box.top - margin - height) + scrollY}px`
    tip.style.setProperty("--arrow", `${Math.min(Math.max(12, box.left + box.width / 2 - left), width - 12)}px`)
  }

  const show = (trigger) => {
    clearTimeout(timer)
    current?.removeAttribute("aria-describedby")
    current = trigger
    fill(trigger)
    tip.hidden = false
    place(trigger)
    trigger.setAttribute("aria-describedby", "tip")
  }
  const hide = () => {
    clearTimeout(timer)
    tip.hidden = true
    current?.removeAttribute("aria-describedby")
    current = undefined
  }
  const triggerOf = (target) => target instanceof Element ? target.closest("[data-tip-title]") : null

  document.addEventListener("pointerover", (event) => {
    const trigger = triggerOf(event.target)
    if (!trigger || trigger === current) return
    clearTimeout(timer)
    timer = setTimeout(() => show(trigger), current ? 0 : 250)
  })
  document.addEventListener("pointerout", (event) => {
    const trigger = triggerOf(event.target)
    if (!trigger || trigger.contains(event.relatedTarget)) return
    clearTimeout(timer)
    timer = setTimeout(hide, 100)
  })
  document.addEventListener("focusin", (event) => {
    const trigger = triggerOf(event.target)
    if (trigger) show(trigger)
  })
  document.addEventListener("focusout", (event) => { if (triggerOf(event.target) === current) hide() })
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && current) hide() })
  addEventListener("scroll", () => { if (current) place(current) }, { passive: true })
  addEventListener("resize", hide)
}

function setupLiveReload() {
  if (!script?.hasAttribute("data-live")) return
  const events = new EventSource(new URL("../__events", assets))
  events.addEventListener("reload", () => location.reload())
}

setTheme(storedTheme() === "light" ? "light" : "dark")
document.getElementById("theme")?.addEventListener("click", () => {
  setTheme(root.dataset.theme === "dark" ? "light" : "dark")
  void renderDiagrams()
})
setupDialog()
setupSearch()
setupTooltips()
setupLiveReload()
void renderDiagrams()

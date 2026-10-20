// Custom tooltips in a real browser: hover and keyboard focus show one styled tooltip with the
// definition, Escape hides it, and it stays inside the viewport. No title attribute is left behind.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import puppeteer from "puppeteer-core"
import { findBrowser } from "../scripts/check.ts"
import { compileCss, renderSite, writeSite } from "../scripts/render.ts"
import { serveFolder } from "../scripts/serve.ts"
import { loadSite } from "../scripts/site.ts"

const valid = join(import.meta.dirname, "fixtures", "valid")
const out = mkdtempSync(join(tmpdir(), "roadmap-creation-tooltip-"))
after(() => { rmSync(out, { recursive: true, force: true }) })

test("ID, glossary and stage tooltips work by hover and keyboard", async() => {
  const site = loadSite(valid)
  mkdirSync(out, { recursive: true })
  writeSite(renderSite(site, [], { live: false, css: compileCss(site) }), out)
  const server = await serveFolder(out)
  const browser = await puppeteer.launch({ executablePath: findBrowser(undefined, process.env["CHROME_PATH"]).path!, headless: true, args: ["--no-sandbox"] })
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 800 })
    await page.goto(`${server.url}ROADMAP.html`, { waitUntil: "load" })
    // Diagrams render after load and push content down; hover only after the layout settles.
    await page.waitForFunction("document.documentElement.dataset.diagrams", { timeout: 30000 })

    assert.equal(await page.$$eval("main [title]", (nodes) => nodes.length), 0, "no native title tooltips")

    // Hover an ID reference: the tooltip shows its type, title, status and defining page.
    const link = (await page.$("a.id[href*='req-01']"))!
    await link.scrollIntoView()
    await link.hover()
    await page.waitForFunction("!document.getElementById('tip').hidden", { timeout: 2000 })
    const hovered = await page.$eval("#tip", (tip) => ({
      text: tip.textContent,
      role: tip.getAttribute("role"),
      box: tip.getBoundingClientRect().toJSON() as DOMRect,
      described: document.querySelector("a.id[href*='req-01']")?.getAttribute("aria-describedby"),
    }))
    assert.match(hovered.text, /Requirement · REQ-01/)
    assert.match(hovered.text, /The tool stores a widget/)
    assert.match(hovered.text, /approved/)
    assert.match(hovered.text, /v1\.0\/SPEC\.md/)
    assert.equal(hovered.role, "tooltip")
    assert.equal(hovered.described, "tip", "trigger points screen readers at the tooltip")
    assert.ok(hovered.box.left >= 0 && hovered.box.right <= 1280 && hovered.box.top >= 0, "tooltip stays inside the viewport")

    await page.keyboard.press("Escape")
    assert.equal(await page.$eval("#tip", (tip) => (tip as HTMLElement).hidden), true, "Escape hides the tooltip")

    // Keyboard focus on a glossary term shows its meaning without a pointer.
    await page.goto(`${server.url}v1.1/DRAFT.html`, { waitUntil: "load" })
    await page.focus("a.term")
    const focused = await page.$eval("#tip", (tip) => ({ hidden: (tip as HTMLElement).hidden, text: tip.textContent }))
    assert.equal(focused.hidden, false)
    assert.match(focused.text, /Glossary/)
    assert.match(focused.text, /The unit that the tool manages/)

    // Stage bars are focusable and list every stage.
    await page.goto(`${server.url}v1.0/STATUS.html`, { waitUntil: "load" })
    await page.focus(".card .stage")
    const stage = await page.$eval("#tip", (tip) => tip.textContent)
    assert.match(stage, /Implementing/)
    assert.match(stage, /✓ Planning/)
    assert.match(stage, /○ Accepted/)
  } finally {
    await browser.close()
    await server.close()
  }
})

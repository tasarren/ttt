// Browser pass for check: load every page headless and report Mermaid, console and request errors.
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import puppeteer from "puppeteer-core"
import { compileCss, renderSite, writeSite } from "./render.ts"
import { serveFolder } from "./serve.ts"
import type { Problem, Site } from "./site.ts"

// Chromium first, then Chrome, then Edge, at their usual Linux, macOS and Windows paths.
const BROWSERS = [
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "C:\\Program Files\\Chromium\\Application\\chrome.exe",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
]

export function findBrowser(flag: string | undefined, env: string | undefined): { path: string | undefined, tried: string[] } {
  const tried: string[] = []
  for (const candidate of [flag, env]) {
    if (!candidate) continue
    tried.push(candidate)
    // An explicit path that does not exist is an error, not a reason to search further.
    return { path: existsSync(candidate) ? candidate : undefined, tried }
  }
  for (const candidate of BROWSERS) {
    tried.push(candidate)
    if (existsSync(candidate)) return { path: candidate, tried }
  }
  return { path: undefined, tried }
}

export async function browserCheck(site: Site, problems: Problem[], browser: string): Promise<Problem[]> {
  const out = mkdtempSync(join(tmpdir(), "roadmap-check-"))
  const found: Problem[] = []
  let close: (() => Promise<void>) | undefined
  let chrome: Awaited<ReturnType<typeof puppeteer.launch>> | undefined
  try {
    const outputs = renderSite(site, problems, { live: false, css: compileCss(site) })
    writeSite(outputs, out)
    const server = await serveFolder(out)
    close = server.close
    chrome = await puppeteer.launch({ executablePath: browser, headless: true, args: ["--no-sandbox", "--disable-gpu"] })
    const pages = outputs.filter((output) => output.path.endsWith(".html"))
    const tab = await chrome.newPage()
    let current = ""
    tab.on("console", (message) => {
      if (message.type() === "error") found.push({ file: current, line: 1, rule: message.text().startsWith("Mermaid error") ? "mermaid" : "browser", message: message.text() })
    })
    tab.on("pageerror", (error) => found.push({ file: current, line: 1, rule: "browser", message: error instanceof Error ? error.message : String(error) }))
    tab.on("requestfailed", (request) => found.push({ file: current, line: 1, rule: "browser", message: `request failed: ${request.url()}` }))
    tab.on("response", (response) => {
      if (response.status() >= 400) found.push({ file: current, line: 1, rule: "browser", message: `${response.status()} ${response.url()}` })
    })
    for (const page of pages) {
      current = sourceOf(site, page.path)
      await tab.goto(`${server.url}${page.path}`, { waitUntil: "load" })
      // client.js sets data-diagrams after every diagram on the page has rendered or failed.
      await tab.waitForFunction("!document.querySelector('figure.diagram') || document.documentElement.dataset.diagrams", { timeout: 30000 })
    }
  } finally {
    await chrome?.close()
    await close?.()
    rmSync(out, { recursive: true, force: true })
  }
  return found
}

function sourceOf(site: Site, html: string): string {
  return site.pages.find((page) => page.path.replace(/\.md$/, ".html") === html)?.path ?? html
}

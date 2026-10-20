// Full check through the real CLI and a real browser: valid site, broken diagram, missing browser.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const cli = join(import.meta.dirname, "..", "scripts", "cli.ts")
const valid = join(import.meta.dirname, "fixtures", "valid")
const scratch = mkdtempSync(join(tmpdir(), "roadmap-creation-check-"))
after(() => { rmSync(scratch, { recursive: true, force: true }) })

// The CLI runs from a scratch folder, as it does from a project root, never from the skill folder.
function run(args: string[], env: Record<string, string> = {}): { code: number | null, out: string } {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: scratch, encoding: "utf8", env: { ...process.env, ...env }, timeout: 120000 })
  return { code: result.status, out: result.stdout + result.stderr }
}

// These tests need Chromium, Chrome or Edge, like check itself. Without one they fail with the lookup message.
test("valid fixture passes the full check", () => {
  const { code, out } = run(["check", valid])
  assert.equal(code, 0, out)
  assert.match(out, /check passed/)
})

test("broken diagram fails with rule mermaid", () => {
  const root = join(scratch, "broken")
  cpSync(valid, root, { recursive: true })
  const file = join(root, "v1.1", "DRAFT.md")
  writeFileSync(file, `${readFileSync(file, "utf8")}\n\`\`\`mermaid\nflowchart LR\n  A -->\n\`\`\`\n`)
  const { code, out } = run(["check", root])
  assert.equal(code, 1, out)
  assert.match(out, /v1\.1\/DRAFT\.md:1 mermaid Mermaid error/)
})

test("missing browser fails with the lookup message", () => {
  const { code, out } = run(["check", valid], { CHROME_PATH: join(scratch, "no-browser") })
  assert.equal(code, 1, out)
  assert.match(out, /no browser found/)
  assert.match(out, /CHROME_PATH/)
})

test("--static skips the browser pass", () => {
  const { code, out } = run(["check", valid, "--static"], { CHROME_PATH: join(scratch, "no-browser") })
  assert.equal(code, 0, out)
})

test("build writes an offline site", () => {
  const out = join(scratch, "site")
  const { code } = run(["build", valid, "--out", out])
  assert.equal(code, 0)
  const home = readFileSync(join(out, "index.html"), "utf8")
  for (const page of ["index.html", "ids.html", "open.html", "history.html", "search.html", "ROADMAP.html", "v1.0/milestones/M01-core/TASKS.html"]) {
    const html = readFileSync(join(out, page), "utf8")
    assert.doesNotMatch(html, /(src|href)="https?:/, `${page} loads nothing from the network`)
  }
  assert.match(home, /class="card/)
  assert.match(readFileSync(join(out, "ids.html"), "utf8"), /DEC-02/)
  assert.ok(readFileSync(join(out, "assets", "search-index.json"), "utf8").includes("REQ-01"))
  const css = readFileSync(join(out, "assets", "viewer.css"), "utf8")
  assert.ok(css.includes("light-dark("), "theme tokens compile")
  assert.ok(css.includes("not-prose"), "typography plugin rules compile")
})

// Live preview: serve a fixture copy, open the reload stream, edit a page and expect a reload event.
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { serve } from "../scripts/serve.ts"

const valid = join(import.meta.dirname, "fixtures", "valid")
const root = mkdtempSync(join(tmpdir(), "roadmap-creation-serve-"))
after(() => { rmSync(root, { recursive: true, force: true }) })

test("serve rebuilds on a change and sends a reload event within 2 s", async() => {
  cpSync(valid, root, { recursive: true })
  const server = await serve(root, 0, () => undefined)
  const controller = new AbortController()
  try {
    const before = await (await fetch(`${server.url}v1.1/DRAFT.html`)).text()
    assert.doesNotMatch(before, /Live edit marker/)

    const stream = await fetch(`${server.url}__events`, { signal: controller.signal })
    const reader = stream.body!.getReader()
    await reader.read() // ": connected"
    const started = Date.now()
    const file = join(root, "v1.1", "DRAFT.md")
    writeFileSync(file, `${readFileSync(file, "utf8")}\nLive edit marker.\n`)

    const decoder = new TextDecoder()
    let received = ""
    while (!received.includes("event: reload")) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => setTimeout(() => { reject(new Error("no reload event within 2 s")) }, 2000)),
      ])
      if (chunk.done) break
      received += decoder.decode(chunk.value)
    }
    assert.ok(Date.now() - started < 2000)
    const afterEdit = await (await fetch(`${server.url}v1.1/DRAFT.html`)).text()
    assert.match(afterEdit, /Live edit marker/)
  } finally {
    controller.abort()
    await server.close()
  }
})

test("serve refuses other methods and paths outside the site", async() => {
  cpSync(valid, root, { recursive: true })
  const server = await serve(root, 0, () => undefined)
  try {
    assert.equal((await fetch(server.url, { method: "POST" })).status, 405)
    assert.equal((await fetch(`${server.url}assets/chunks/mermaid.esm.min/..%2F..%2F..%2Fpackage.json`)).status, 404)
    const home = await fetch(server.url)
    assert.equal(home.headers.get("cache-control"), "no-store")
    assert.equal(home.headers.get("x-content-type-options"), "nosniff")
  } finally {
    await server.close()
  }
})

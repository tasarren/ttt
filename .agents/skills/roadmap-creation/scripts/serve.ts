// Local HTTP serving: the live preview (in memory, rebuilt on change) and a built folder for check.
import { watch } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { extname, join, normalize, sep } from "node:path"
import { compileCss, mermaidChunks, renderSite, SKILL_DIR } from "./render.ts"
import type { Output } from "./render.ts"
import { loadSite } from "./site.ts"
import type { Problem } from "./site.ts"
import { validate } from "./validate.ts"

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
}
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }

export interface Server { url: string, close: () => Promise<void> }

// Reads one file: from memory when present, otherwise from disk below one of the allowed roots.
type Lookup = (path: string) => Promise<Output["content"] | undefined>

function diskLookup(roots: [prefix: string, dir: string][]): Lookup {
  return async(path) => {
    for (const [prefix, dir] of roots) {
      if (!path.startsWith(prefix)) continue
      const file = normalize(join(dir, path.slice(prefix.length)))
      if (!file.startsWith(dir + sep)) return undefined
      try { return await readFile(file) } catch { return undefined }
    }
    return undefined
  }
}

async function listen(lookup: Lookup, port: number, events?: (request: IncomingMessage, response: ServerResponse) => void): Promise<Server & { raw: ReturnType<typeof createServer> }> {
  const server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405).end(); return }
    let path: string
    try {
      path = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname)
    } catch {
      response.writeHead(400).end("Invalid URL")
      return
    }
    if (path === "/__events" && events) { events(request, response); return }
    if (path.endsWith("/")) path += "index.html"
    lookup(path).then((body) => {
      if (body === undefined) { response.writeHead(404, HEADERS).end("Not found"); return }
      response.writeHead(200, { ...HEADERS, "Content-Type": TYPES[extname(path)] ?? "application/octet-stream" })
      response.end(request.method === "HEAD" ? undefined : body)
    }, () => response.writeHead(500).end())
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  const address = server.address()
  const actual = typeof address === "object" && address ? address.port : port
  return { url: `http://127.0.0.1:${actual}/`, raw: server, close: () => new Promise((resolve) => { server.close(() => { resolve() }) }) }
}

// Serve a built site folder. check uses this, on a free port.
export async function serveFolder(dir: string): Promise<Server> {
  const { url, close } = await listen(diskLookup([["/", dir]]), 0)
  return { url, close }
}

export async function serve(root: string, port: number, report: (problems: Problem[]) => void): Promise<Server> {
  let files = new Map<string, Output["content"]>()
  let css = ""
  let theme: string | undefined
  const clients = new Set<ServerResponse>()

  // ponytail: full rebuild on every change. Ceiling is a few hundred pages; rebuild one page if a rebuild exceeds 500 ms.
  const build = (recompileCss: boolean): void => {
    const site = loadSite(root)
    if (recompileCss || site.theme !== theme) {
      css = compileCss(site)
      theme = site.theme
    }
    const problems = validate(site)
    files = new Map(renderSite(site, problems, { live: true, css }).map((output) => [`/${output.path}`, output.content]))
    report(problems)
  }
  build(true)

  let timer: NodeJS.Timeout | undefined
  const changed = (recompileCss: boolean): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        build(recompileCss)
        for (const client of clients) client.write("event: reload\ndata: \n\n")
      } catch(error) {
        process.stderr.write(`rebuild failed: ${(error as Error).message}\n`)
      }
    }, 80)
  }
  const watchers = [
    watch(root, { recursive: true }, (_event, name) => {
      if (!name || name.split(sep).some((part) => part.startsWith(".") || part === "node_modules")) return
      changed(name.endsWith(".css"))
    }),
    watch(join(SKILL_DIR, "viewer"), () => { changed(true) }),
  ]

  // Mermaid chunks stay on disk; everything else comes from the in-memory build.
  const disk = diskLookup([["/assets/chunks/mermaid.esm.min/", mermaidChunks()]])
  const server = await listen(async(path) => files.get(path) ?? disk(path), port, (request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "Connection": "keep-alive" })
    response.write(": connected\n\n")
    clients.add(response)
    request.on("close", () => clients.delete(response))
  })
  return {
    url: server.url,
    close: async() => {
      for (const watcher of watchers) watcher.close()
      clearTimeout(timer)
      for (const client of clients) client.end()
      await server.close()
    },
  }
}

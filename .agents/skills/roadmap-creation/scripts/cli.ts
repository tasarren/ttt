// Entry point: node scripts/cli.ts <serve|build|check> <plans> [options]
import { existsSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { browserCheck, findBrowser } from "./check.ts"
import { compileCss, relativeOut, renderSite, writeSite } from "./render.ts"
import { serve } from "./serve.ts"
import { loadSite } from "./site.ts"
import type { Problem } from "./site.ts"
import { validate } from "./validate.ts"

const usage = `Usage:
  node scripts/cli.ts serve <plans> [--port 4317]
  node scripts/cli.ts build <plans> [--out <plans>/.site]
  node scripts/cli.ts check <plans> [--chrome <path>] [--static]`

export function formatProblems(problems: Problem[]): string {
  return problems.map((problem) => `${problem.file}:${problem.line} ${problem.rule} ${problem.message}`).join("\n")
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "4317" },
      out: { type: "string" },
      chrome: { type: "string" },
      static: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  const [command, plans] = positionals
  if (values.help || !command || !plans) {
    process.stdout.write(`${usage}\n`)
    return values.help ? 0 : 2
  }
  const root = resolve(plans)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`${plans} is not a folder\n`)
    return 2
  }
  switch (command) {
    case "serve": {
      const port = Number(values.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        process.stderr.write(`invalid port ${values.port}\n`)
        return 2
      }
      const preview = await serve(root, port, (problems) => {
        process.stdout.write(problems.length ? `${problems.length} check problems; the page banner lists them\n` : "check passed\n")
      })
      process.stdout.write(`Roadmap viewer: ${preview.url}\nWatching ${root}. Press Ctrl+C to stop.\n`)
      await new Promise<void>((resolve) => {
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void preview.close().then(resolve) })
      })
      return 0
    }
    case "build": {
      const site = loadSite(root)
      const problems = validate(site)
      const out = resolve(values.out ?? join(root, ".site"))
      writeSite(renderSite(site, problems, { live: false, css: compileCss(site) }), out)
      if (problems.length) process.stderr.write(`${formatProblems(problems)}\n${problems.length} check problems (build continues)\n`)
      process.stdout.write(`Built ${site.pages.length} pages into ${relativeOut(process.cwd(), out)}\n`)
      return 0
    }
    case "check": {
      const site = loadSite(root)
      const problems = validate(site)
      if (!values.static) {
        const browser = findBrowser(values.chrome, process.env["CHROME_PATH"])
        if (browser.path) {
          problems.push(...await browserCheck(site, problems, browser.path))
        } else {
          problems.push({
            file: ".", line: 1, rule: "browser",
            message: `no browser found. Tried: ${browser.tried.join(", ")}. Install Chromium, Chrome or Edge, or pass --chrome <path> or set CHROME_PATH. Use --static to skip diagram checks.`,
          })
        }
      }
      if (problems.length) process.stderr.write(`${formatProblems(problems)}\n${problems.length} problems\n`)
      else process.stdout.write(`check passed: ${site.pages.length} pages, ${site.definitions.size} IDs\n`)
      return problems.length ? 1 : 0
    }
    default:
      process.stderr.write(`unknown command ${command}\n${usage}\n`)
      return 2
  }
}

process.exitCode = await main()

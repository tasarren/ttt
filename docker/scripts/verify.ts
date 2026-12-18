// Container check: install the packed ttt, run the harness lab, uninstall. Exit code: failed lab cases, or 1.
import { execFileSync } from "node:child_process"
import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { COMMAND, TARGETS } from "./harness.ts"
import { lab, SUMMARY } from "./lab.ts"
import { line, progress, redact } from "./log.ts"
import { DIR, wanted } from "./settings.ts"

const VERSIONS = join(DIR.out, "versions.txt")
const PACKAGE = "@tasarren/ttt"
const TARBALL_PREFIX = "tasarren-ttt-"
const TOOLS: readonly (readonly [string, string])[] = [
  ["node", "--version"], ["pnpm", "--version"], ["tmux", "-V"],
  ...[...new Set(TARGETS.map((target) => COMMAND[target][0]!))].map((bin) => [bin, "--version"] as const),
]

function sh(command: string, ...args: string[]): string {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

function versions(): void {
  progress("verify", "tool versions")
  for (const [tool, flag] of TOOLS) {
    let version: string
    try { version = line(sh(tool, flag)) } catch { version = "missing" }
    appendFileSync(VERSIONS, `${tool}: ${version}\n`)
  }
}

function install(): void {
  const tarball = readdirSync(DIR.pack).find((name) => name.startsWith(TARBALL_PREFIX))
  if (tarball === undefined) throw new Error(`no tarball in ${DIR.pack}`)
  progress("verify", `install ${tarball}`)
  sh("pnpm", "add", "-g", join(DIR.pack, tarball))
  const version = sh("ttt", "--version")
  if (!tarball.includes(version)) throw new Error(`ttt --version ${version} does not match ${tarball}`)
}

function uninstall(): void {
  progress("verify", `uninstall ${PACKAGE}`)
  sh("pnpm", "remove", "-g", PACKAGE)
  let found = true
  try { sh("bash", "-c", "command -v ttt") } catch { found = false }
  if (found) throw new Error("ttt still on PATH after pnpm remove -g")
}

try {
  rmSync(SUMMARY, { force: true })
  rmSync(VERSIONS, { force: true })
  const harnesses = wanted()
  versions()
  install()
  const failed = await lab(harnesses)
  uninstall()
  process.stdout.write(`\n${readFileSync(VERSIONS, "utf8")}${readFileSync(SUMMARY, "utf8")}`)
  process.exitCode = failed
} catch(error) {
  // Startup errors (pnpm, harness output) can echo environment values: redacted like every log.
  const failure = error as { message?: string, stderr?: string }
  process.stderr.write(`verify: ${redact(`${failure.message ?? String(error)}\n${failure.stderr ?? ""}`)}\n`)
  process.exitCode = 1
}

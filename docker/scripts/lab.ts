// Harness lab: proves the ttt behaviour only a real harness shows, through its real TUI in a tmux pane.
// vitest covers the rest. Each harness gets one registered, GUI-stamped pane (no pane pastes), so every
// notice the model sees came through its hook, plugin or native wake. Nothing is typed into a TUI except
// the case prompts; idle wake types nothing at all.
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { route } from "./auth.ts"
import { CASES, UNSUPPORTED } from "./cases.ts"
import type { Case } from "./cases.ts"
import { configure, tttConfig } from "./configs.ts"
import { HARNESS_OF, HARNESSES, PANE_NAME, STOP, setupTarget } from "./harness.ts"
import type { Target } from "./harness.ts"
import { append, line, progress } from "./log.ts"
import { Failure, Pane, run } from "./pane.ts"
import { DIR, HOOK_LOG, LOGS, SENDER, SESSION, WORK } from "./settings.ts"

export const SUMMARY = join(DIR.out, "summary.txt")
const BOOT_LOG = join(LOGS, "lab.log")
const SHIM_DIR = join(DIR.lab, "bin")
const RESULT = { pass: "PASS", na: "n/a", fail: "FAIL" } as const

function summary(target: Target, label: string, result: string): void {
  append(SUMMARY, `${target.padEnd(20)} ${label.padEnd(15)} ${result}\n`)
}

/** A `ttt` first on PATH that logs each hook call with its output to HOOK_LOG, then behaves as the real one. */
function shim(): void {
  const real = execFileSync("bash", ["-c", "command -v ttt"], { encoding: "utf8" }).trim()
  mkdirSync(SHIM_DIR, { recursive: true })
  writeFileSync(join(SHIM_DIR, "ttt"), [
    "#!/usr/bin/env bash",
    `[ "$1" = hook ] || exec ${real} "$@"`,
    // Claude's wake hook speaks on stderr, the others on stdout; both are logged and passed on.
    "err=$(mktemp)",
    `out=$(${real} "$@" 2>"$err"); rc=$?`,
    "e=$(<\"$err\"); rm -f \"$err\"",
    `printf '%s %s rc=%s %s %s\\n' "$(date +%s%3N)" "$*" "$rc" "\${out//$'\\n'/ }" "\${e//$'\\n'/ }" >> ${HOOK_LOG}`,
    "printf '%s' \"$out\"; printf '%s' \"$e\" >&2",
    "exit \"$rc\"",
    "",
  ].join("\n"), { mode: 0o755 })
  process.env["PATH"] = `${SHIM_DIR}:${process.env["PATH"] ?? ""}`
  // Login shells (Codex runs its commands in one) reset PATH from /etc/profile; this puts the lab PATH back.
  writeFileSync(join(homedir(), ".bash_profile"), `export PATH=${JSON.stringify(process.env["PATH"])}\n`)
}

/** The tmux session, the git project and the lab sender's chat. */
async function boot(): Promise<NodeJS.ProcessEnv> {
  progress("lab", "starting tmux session, project and sender")
  mkdirSync(join(WORK, "sub"), { recursive: true })
  await run(BOOT_LOG, "git", ["init", "-q", WORK])
  await run(BOOT_LOG, "tmux", ["new-session", "-d", "-s", SESSION, "-x", "200", "-y", "50", "-c", WORK])
  // A login shell would reset PATH from /etc/profile; pane shells keep the lab environment instead.
  await run(BOOT_LOG, "tmux", ["set-option", "-g", "default-command", "bash --noprofile"])
  const joined = await run(BOOT_LOG, "ttt", ["join", SESSION, "--name", SENDER])
  const chat = /TTT_CHAT=(\S+)/.exec(joined.stdout)?.[1]
  if (chat === undefined) throw new Error(`sender join failed: ${line(joined.stderr)}`)
  return { TTT_CHAT: chat }
}

async function runCase(pane: Pane, name: Case): Promise<boolean> {
  pane.log = join(LOGS, pane.target, `${name}.log`)
  pane.scope = `${pane.target} ${name}`
  let result: string = RESULT.pass
  if (UNSUPPORTED[pane.target]?.includes(name)) result = RESULT.na
  else {
    const start = Date.now()
    pane.say("start")
    try {
      // ponytail: no case-wide timer; every wait and command is bounded, so a case ends within their sum.
      await CASES[name](pane)
    } catch(error) {
      // Only the lab-named step leaves the container; tool and model output stay in the in-memory raw log.
      const step = error instanceof Failure ? error.message : "error"
      append(pane.log, `FAIL ${step}\n${error instanceof Failure ? error.detail : String(error)}\n`)
      result = `${RESULT.fail} ${step}`
    }
    pane.say(`${result.split(" ")[0]!} in ${Math.round((Date.now() - start) / 1_000)}s`)
  }
  summary(pane.target, name, result)
  return !result.startsWith(RESULT.fail)
}

/** Ends the harness's pane, its shared background process and native wake, so the next harness starts clean. */
async function cleanup(pane: Pane): Promise<void> {
  pane.scope = pane.target
  pane.say("cleanup")
  append(join(LOGS, pane.target, "screen.txt"), await pane.capture(pane.id, "-1000"))
  await pane.tmux("kill-pane", "-t", pane.id)
  const stop = STOP[pane.target]
  if (stop) await pane.run(stop[0]!, stop.slice(1))
  await pane.wake(false)
}

async function targetRun(target: Target, sender: NodeJS.ProcessEnv): Promise<number> {
  const using = route(HARNESS_OF[target])
  progress(target, `route ${using}`)
  summary(target, "route", using)
  // Reset the global harness configs and project setup files a previous target's setup_remove case kept.
  configure(WORK)
  for (const harness of HARNESSES) rmSync(setupTarget(harness, WORK).path, { force: true })
  tttConfig(false, target)
  const name = PANE_NAME[target]
  const id = (await run(BOOT_LOG, "tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", SESSION, "-n", name, "-c", WORK])).stdout.trim()
  const pane = new Pane(target, name, id, sender, BOOT_LOG)
  let failed = 0
  for (const name of Object.keys(CASES) as Case[]) {
    if (!await runCase(pane, name)) failed += 1
  }
  await cleanup(pane)
  return failed
}

/** Runs every case for each target; returns the failed count. */
export async function lab(targets: readonly Target[]): Promise<number> {
  configure(WORK)
  const path = process.env["PATH"]
  shim()
  process.env["HISTFILE"] = "/dev/null"
  appendFileSync(SUMMARY, "")
  const sender = await boot()
  let failed = 0
  for (const target of targets) failed += await targetRun(target, sender)
  // verify's uninstall check must not see the shim.
  process.env["PATH"] = path
  return failed
}

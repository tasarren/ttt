import { access } from "node:fs/promises"
import { delimiter, isAbsolute, join } from "node:path"

import { CheckState, MIN_TMUX_VERSION, OptionScope, PROFILES, UserOption } from "@ttt/tmux"
import type { OptionCheck, SetupProfile, TreePane, TreeSession, TreeWindow } from "@ttt/tmux"

import { parseCommandArgs } from "../../args.ts"
import { CliError, usageError } from "../../cli-error.ts"
import type { HarnessSettings } from "../../harnesses.ts"
import { readSessionRecord, withRecords } from "../../client/records.ts"
import { parseSessionRecordText } from "../../session-record.ts"
import { SkillState, skillInstalls } from "../../skill-status.ts"
import type { TmuxVerb, TmuxVerbContext } from "../../tmux-context.ts"

const DOCTOR_OPTIONS = { json: { type: "boolean", default: false }, strict: { type: "boolean", default: false } } as const

export const Severity = { Ok: "ok", Warn: "warn", Fail: "fail" } as const
export type Severity = (typeof Severity)[keyof typeof Severity]

export interface Finding {
  severity: Severity
  subject: string
  detail: string
  fix?: string
}

/** `ttt tmux doctor [--json] [--strict]`: read-only checks; `--strict` exits 1 on any warning. */
export const doctor: TmuxVerb = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, DOCTOR_OPTIONS)
  if (positionals.length > 0) throw usageError("usage: ttt tmux doctor [--json] [--strict]")
  if (ctx.session === undefined) throw usageError("not inside tmux; pass --session NAME before the command")
  const findings = await diagnose(ctx, ctx.session)
  if (values.json) process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`)
  else process.stdout.write(findings.map(formatFinding).join("\n") + "\n")
  const worst = findings.some((finding) => finding.severity === Severity.Fail) ? Severity.Fail
    : findings.some((finding) => finding.severity === Severity.Warn) ? Severity.Warn : Severity.Ok
  if (worst === Severity.Fail || (values.strict && worst === Severity.Warn)) throw new CliError(`doctor found problems in ${ctx.session}`)
}

async function diagnose(ctx: TmuxVerbContext, session: string): Promise<Finding[]> {
  const tree = await ctx.tmux.inventory.tree(session)
  const profile = await profileOf(ctx, session)
  return [
    await serverFinding(ctx),
    ...clientFindings(tree, session),
    ...profile.findings,
    ...(profile.profile ? await profileFindings(ctx, session, profile.profile, tree) : []),
    ...(await harnessFindings(ctx.settings.harnesses, ctx.settings.path)),
    ...(await skillFindings(ctx.version)),
  ]
}

/** One row per harness `open --harness` may start: is its binary reachable from here. */
async function harnessFindings(harnesses: HarnessSettings, searchPath: string | undefined): Promise<Finding[]> {
  const findings: Finding[] = []
  const where = harnesses.source === "shipped" ? "shipped presets (no harnesses section in settings)" : `declared in ${harnesses.source}`
  findings.push({ severity: Severity.Ok, subject: "harnesses", detail: `${Object.keys(harnesses.declared).join(", ")}; ${where}; default ${harnesses.defaultName ?? "none (a bare --harness is refused)"}` })
  for (const harness of Object.values(harnesses.declared)) {
    const found = await findBinary(harness.bin, searchPath)
    if (found === undefined) {
      findings.push({ severity: Severity.Warn, subject: `harness ${harness.name}`, detail: `bin ${JSON.stringify(harness.bin)} not found${isAbsolute(harness.bin) ? "" : " on PATH"}`, fix: `install it, or set harnesses.${harness.name}.bin in settings` })
    } else {
      findings.push({ severity: Severity.Ok, subject: `harness ${harness.name}`, detail: found })
    }
  }
  return findings
}

/** The first word of `bin` resolved like a shell would: absolute as is, else each PATH entry. */
async function findBinary(bin: string, searchPath: string | undefined): Promise<string | undefined> {
  const program = bin.split(" ")[0]!
  const candidates = isAbsolute(program) || program.includes("/") ? [program] : (searchPath ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, program))
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // not here; try the next PATH entry
    }
  }
  return undefined
}

async function serverFinding(ctx: TmuxVerbContext): Promise<Finding> {
  const info = await ctx.tmux.inventory.serverInfo()
  const config = info.configFiles ? `, config ${info.configFiles}` : ""
  return { severity: Severity.Ok, subject: "tmux", detail: `${info.version} on ${info.socketPath}${config} (minimum ${MIN_TMUX_VERSION.join(".")})` }
}

function clientFindings(tree: TreeSession, session: string): Finding[] {
  const findings: Finding[] = []
  if (!tree.attached) findings.push({ severity: Severity.Warn, subject: "clients", detail: "no client attached; popups and status redraws wait for an attach", fix: `tmux attach -t ${session}` })
  if (tree.group !== undefined) findings.push({ severity: Severity.Warn, subject: "session group", detail: `session belongs to group ${tree.group}; grouped panes list under the original session only, which confuses identity` })
  if (tree.windows.length === 0) findings.push({ severity: Severity.Warn, subject: "windows", detail: "session has no windows" })
  return findings
}

/** The `@ttt_setup` marker resolved to a profile, or the finding that explains why not. */
async function profileOf(ctx: TmuxVerbContext, session: string): Promise<{ profile: SetupProfile | undefined; findings: Finding[] }> {
  const name = await ctx.tmux.options.get({ scope: OptionScope.Session, target: session, key: UserOption.Setup })
  if (name === undefined) {
    return { profile: undefined, findings: [{ severity: Severity.Warn, subject: "setup", detail: "session was not set up by ttt", fix: `ttt tmux setup --name ${session} (new session) or run inside one created by setup` }] }
  }
  const profile = PROFILES[name]
  if (!profile) return { profile: undefined, findings: [{ severity: Severity.Fail, subject: "setup", detail: `session claims profile ${name}, which this ttt does not know` }] }
  const stored = await withRecords(ctx.binPath, (call) => readSessionRecord(call, session))
  const record = stored === undefined ? undefined : parseSessionRecordText(stored.data, `session record ${stored.session}`)
  const findings: Finding[] = [{ severity: Severity.Ok, subject: "setup", detail: `profile ${profile.name}${record ? `, recorded ${record.createdAt}` : " (no session record stored)"}` }]
  if (record) {
    await access(record.hookBin).catch(() => {
      findings.push({ severity: Severity.Fail, subject: "hook", detail: `hook binary ${record.hookBin} no longer exists; new windows silently stay unnormalized`, fix: "recreate the session with ttt tmux setup, or reinstall ttt at that path" })
    })
  }
  return { profile, findings }
}

/** Options off-profile, hook state, and per-window pane health for a session that was set up. */
async function profileFindings(ctx: TmuxVerbContext, session: string, profile: SetupProfile, tree: TreeSession): Promise<Finding[]> {
  const findings: Finding[] = []
  const report = await ctx.tmux.setup.check(session, profile)
  for (const check of report.checks) {
    if (check.state === CheckState.Off) findings.push(offProfile(check))
  }
  if (!report.hookInstalled) findings.push({ severity: Severity.Warn, subject: "hook", detail: "after-new-window hook missing; windows opened by hand are not normalized" })
  for (const line of await ctx.tmux.hooks.failures("_normalize-window")) findings.push({ severity: Severity.Warn, subject: "hook", detail: line.trim() })
  const historyLimit = Number(profile.options.find((option) => option.key === "history-limit")?.value ?? 0)
  const live = tree.windows.flatMap((window) => window.panes)
  for (const window of tree.windows) findings.push(...windowFindings(window, historyLimit, live))
  return findings
}

function windowFindings(window: TreeWindow, historyLimit: number, live: TreePane[]): Finding[] {
  const subject = `window ${window.name}`
  const findings: Finding[] = []
  if (!window.panes.some((pane) => pane.agent === window.name)) {
    findings.push({ severity: Severity.Ok, subject, detail: `unregistered: pane ${window.panes[0]?.index ?? 1} receives until something there runs ttt` })
  }
  for (const pane of window.panes) {
    if (pane.agent === undefined || pane.agent === window.name) continue
    // A second agent's name must not be a window's name too: the stamp would win and the window's main agent go unreachable.
    const collides = live.find((other) => other.window === pane.agent && other.windowId !== window.id)
    if (collides) findings.push({ severity: Severity.Warn, subject, detail: `pane ${pane.pane} is stamped @ttt_agent=${pane.agent}, also the name of window ${collides.windowId}; messages to ${pane.agent} land here, not there`, fix: `tmux set-option -p -t ${pane.pane} -u @ttt_agent, then run ttt in that pane to register it as ${window.name}-N` })
    const twin = live.find((other) => other.agent === pane.agent && other.pane !== pane.pane)
    if (twin && twin.pane > pane.pane) findings.push({ severity: Severity.Warn, subject, detail: `panes ${pane.pane} and ${twin.pane} are both stamped @ttt_agent=${pane.agent}; the first wins`, fix: `tmux set-option -p -t ${twin.pane} -u @ttt_agent` })
  }
  for (const pane of window.panes) {
    if (pane.dead) findings.push({ severity: Severity.Warn, subject, detail: `pane ${pane.pane} is dead`, fix: `ttt tmux respawn ${pane.agent ?? window.name}` })
    if (pane.historyLimit < historyLimit) findings.push({ severity: Severity.Warn, subject, detail: `pane ${pane.pane} keeps only ${pane.historyLimit} lines of history` })
  }
  return findings
}

/** Read-only: agents need the shipped skill to match the shipped binary. Installing is the installer's job. */
async function skillFindings(binaryVersion: string): Promise<Finding[]> {
  const installs = await skillInstalls()
  const present = installs.filter((install) => install.state !== SkillState.Missing)
  if (present.length === 0) {
    return [{ severity: Severity.Warn, subject: "skill", detail: "no ttt skill installed for any agent", fix: "npx skills add tasarren/ttt (or: npx skills add \"$(npm root -g)/@tasarren/ttt\")" }]
  }
  return present.map((install) => {
    const where = install.state === SkillState.Copy ? "copy" : `symlink -> ${install.target ?? "?"}`
    if (install.state === SkillState.Broken) {
      return { severity: Severity.Warn, subject: `skill ${install.harness}`, detail: `${where} (target missing)`, fix: `remove ${install.path} and reinstall: npx skills add tasarren/ttt` }
    }
    if (install.version === binaryVersion) {
      return { severity: Severity.Ok, subject: `skill ${install.harness}`, detail: `${where}, v${install.version}` }
    }
    return {
      severity: Severity.Warn,
      subject: `skill ${install.harness}`,
      detail: `${where}, ${install.version === undefined ? "unversioned" : `v${install.version}`} but ttt is v${binaryVersion}`,
      fix: install.state === SkillState.Symlink ? "the link target is stale; update the checkout or package it points to" : "npx skills update ttt, or reinstall from the current package",
    }
  })
}

function offProfile(check: OptionCheck): Finding {
  const where = check.scope === OptionScope.Server ? "server" : `${check.scope} ${check.target}`
  return {
    severity: check.mode === "assert" ? Severity.Warn : Severity.Fail,
    subject: `${where} ${check.key}`,
    detail: `is ${check.found ?? "unset"}, wanted ${check.wanted}: ${check.why}`,
    ...(check.mode === "assert" ? {} : { fix: `tmux set-option ${check.scope === OptionScope.Server ? "-s" : check.scope === OptionScope.Window ? `-w -t ${check.target}` : `-t ${check.target}`} ${check.key} ${JSON.stringify(check.wanted)}` }),
  }
}

function formatFinding(finding: Finding): string {
  const mark = finding.severity === Severity.Ok ? "ok  " : finding.severity === Severity.Warn ? "warn" : "FAIL"
  return `${mark} ${finding.subject}: ${finding.detail}${finding.fix ? `\n     fix: ${finding.fix}` : ""}`
}

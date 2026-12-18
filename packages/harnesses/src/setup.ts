import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { findNodeAtLocation, getNodeValue, parseTree, printParseErrorCode } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"

import {
  CliError,
  NATIVE_HARNESSES,
  RuntimeBindingKind,
  cliCommand,
  errorMessage,
  isErrno,
  runCommand,
  usageError,
  wakePath,
} from "@ttt/core"
import type { CommandContext, CommandDef, SetupPaths } from "@ttt/core"
import type { Command } from "commander"

const USAGE = "usage: ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]"
const execFileAsync = promisify(execFile)
const HOOK_TIMEOUT_SECONDS = 20
const END_HOOK_TIMEOUT_SECONDS = 3

export type SetupPathResolver = (ctx: CommandContext) => SetupPaths

interface SetupOptions {
  project?: boolean
  remove?: boolean
}

interface Target {
  path: string
  /** OpenCode reads JSONC; Claude, Codex and Antigravity hook files are strict JSON. */
  jsonc: boolean
}

interface HookEntry {
  event: string
  hook: { type: "command"; command: string; timeout: number; asyncRewake?: true }
}

function hookEntry(event: string, command: string, timeout = HOOK_TIMEOUT_SECONDS, asyncRewake = false): HookEntry {
  return { event, hook: { type: "command", command, timeout, ...(asyncRewake ? { asyncRewake: true as const } : {}) } }
}

/** One harness's config file: where it lives (user folder, then the file per scope) and how TTT edits it. */
interface SetupTarget {
  /** The user-scope folder whose presence means the harness is installed. */
  userFolder(paths: SetupPaths): string
  target(project: boolean, paths: SetupPaths): Target
  edit(target: Target, remove: boolean, home: string): Promise<boolean>
}

function hookTarget(
  entries: HookEntry[],
  userFolder: (paths: SetupPaths) => string,
  file: (project: boolean, paths: SetupPaths) => string,
): SetupTarget {
  return {
    userFolder,
    target: (project, paths) => ({ path: file(project, paths), jsonc: false }),
    edit: (target, remove) => editHooks(target, entries, remove),
  }
}

const SETUP_TARGETS: Readonly<Record<SetupHarness, SetupTarget>> = {
  [RuntimeBindingKind.Claude]: hookTarget(
    [
      hookEntry("UserPromptSubmit", "ttt hook claude"),
      hookEntry("SessionStart", "ttt hook claude --watch"),
      hookEntry("FileChanged", "ttt hook claude --wake", HOOK_TIMEOUT_SECONDS, true),
      hookEntry("SessionEnd", "ttt hook claude --end", END_HOOK_TIMEOUT_SECONDS),
    ],
    (paths) => join(paths.home, ".claude"),
    (project, paths) => join(project ? paths.cwd : paths.home, ".claude", "settings.json"),
  ),
  [RuntimeBindingKind.Codex]: hookTarget(
    [hookEntry("UserPromptSubmit", "ttt hook codex"), hookEntry("SessionStart", "ttt hook codex --start")],
    (paths) => paths.codexHome,
    (project, paths) => join(project ? join(paths.cwd, ".codex") : paths.codexHome, "hooks.json"),
  ),
  [RuntimeBindingKind.OpenCode]: {
    userFolder: (paths) => (paths.opencodeConfig === undefined ? join(paths.xdgConfigHome, "opencode") : dirname(paths.opencodeConfig)),
    target(project, paths) {
      if (!project && paths.opencodeConfig !== undefined) return { path: paths.opencodeConfig, jsonc: true }
      return { path: opencodeFile(project ? paths.cwd : join(paths.xdgConfigHome, "opencode")), jsonc: true }
    },
    edit: editOpenCode,
  },
  [RuntimeBindingKind.Antigravity]: {
    userFolder: (paths) => join(paths.home, ".gemini"),
    target: (project, paths) => ({
      path: project ? join(paths.cwd, ".agents", "hooks.json") : join(paths.home, ".gemini", "config", "hooks.json"),
      jsonc: false,
    }),
    edit: (target, remove) => editAntigravity(target, remove),
  },
}

const SETUP_HARNESSES = NATIVE_HARNESSES
type SetupHarness = (typeof SETUP_HARNESSES)[number]

function isSetupHarness(value: string): value is SetupHarness {
  return (SETUP_HARNESSES as readonly string[]).includes(value)
}

export function defaultSetupPaths(ctx?: CommandContext): SetupPaths {
  const userHome = resolve(homedir())
  return {
    home: userHome,
    cwd: resolve(process.cwd()),
    codexHome: ctx?.settings.routeHomes.codexHome ?? join(userHome, ".codex"),
    xdgConfigHome: join(userHome, ".config"),
  }
}

async function checkoutRoot(cwd: string): Promise<string> {
  const root = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd }).then(({ stdout }) => stdout.trim(), () => "")
  return root || cwd
}

/**
 * `ttt setup [HARNESS] [--project] [--remove]`: add or remove only the TTT entries in a harness file.
 * No harness means every installed one, or all four with `--project`.
 * `claude --remove` also deletes the wake trigger folder `<TTT_HOME>/wake/`.
 */
export class HarnessSetup {
  private readonly resolvePaths: SetupPathResolver

  constructor(resolvePaths: SetupPathResolver = defaultSetupPaths) {
    this.resolvePaths = resolvePaths
  }

  readonly command: CommandDef = {
    name: "setup",
    build: (scope) => this.define(async(harness, options) => {
      await scope(async(ctx) => {
        await this.install(harness, options, this.resolvePaths(ctx), ctx.settings.home, ctx.stdout)
      })
    }),
  }

  /** Runs `ttt setup` ARGV against explicit PATHS and HOME. */
  async run(argv: string[], paths: SetupPaths, home: string, stdout: NodeJS.WritableStream = process.stdout): Promise<void> {
    await runCommand(this.define((harness, options) => this.install(harness, options, paths, home, stdout)), argv)
  }

  private define(action: (harness: string | undefined, options: SetupOptions) => Promise<void>): Command {
    return cliCommand("setup", USAGE, "Install or remove TTT hooks/plugins for Claude, Codex, OpenCode, or Antigravity")
      .argument("[harness]")
      .option("--project")
      .option("--remove")
      .action(action)
  }

  private async install(
    name: string | undefined,
    options: SetupOptions,
    paths: SetupPaths,
    home: string,
    stdout: NodeJS.WritableStream,
  ): Promise<void> {
    if (name !== undefined && !isSetupHarness(name)) throw usageError(USAGE)
    const project = options.project === true
    const remove = options.remove === true
    const scope = project ? { ...paths, cwd: await checkoutRoot(paths.cwd) } : paths
    if (name !== undefined) {
      const { path, changed } = await this.apply(name, project, remove, scope, home)
      stdout.write(changed ? `updated ${path}\n` : "unchanged\n")
      this.codexTrustHint(name, changed, remove, stdout)
      return
    }
    for (const harness of SETUP_HARNESSES) {
      if (!project && !existsSync(SETUP_TARGETS[harness].userFolder(paths))) {
        stdout.write(`skipped ${harness}: not installed\n`)
        continue
      }
      const { path, changed } = await this.apply(harness, project, remove, scope, home)
      stdout.write(`${changed ? "updated" : "unchanged"} ${path}\n`)
      this.codexTrustHint(harness, changed, remove, stdout)
    }
  }

  private async apply(
    harness: SetupHarness,
    project: boolean,
    remove: boolean,
    paths: SetupPaths,
    home: string,
  ): Promise<{ path: string; changed: boolean }> {
    const setupTarget = SETUP_TARGETS[harness]
    const target = setupTarget.target(project, paths)
    const changed = await setupTarget.edit(target, remove, home)
    if (harness === RuntimeBindingKind.Claude && remove) await rm(wakePath(home), { recursive: true, force: true })
    return { path: target.path, changed }
  }

  private codexTrustHint(harness: SetupHarness, changed: boolean, remove: boolean, stdout: NodeJS.WritableStream): void {
    if (changed && harness === RuntimeBindingKind.Codex && !remove) stdout.write("run /hooks in Codex once to trust the TTT hook\n")
  }
}

export const setupCommand: CommandDef = new HarnessSetup().command

function opencodeFile(directory: string): string {
  const jsonc = join(directory, "opencode.jsonc")
  const json = join(directory, "opencode.json")
  if (existsSync(jsonc)) return jsonc
  return existsSync(json) ? json : jsonc
}

async function editHooks(target: Target, entries: HookEntry[], remove: boolean): Promise<boolean> {
  const original = await readDocument(target.path)
  let next = original
  for (const entry of entries) next = remove ? removeHook(next, target, entry) : addHook(next, target, entry)
  if (next === original) return false
  await writeDocument(target.path, next)
  return true
}

const ANTIGRAVITY_HOOK_COMMAND = { type: "command", command: "ttt hook antigravity", timeout: HOOK_TIMEOUT_SECONDS }
const ANTIGRAVITY_HOOK = JSON.stringify({ PreInvocation: [ANTIGRAVITY_HOOK_COMMAND], Stop: [ANTIGRAVITY_HOOK_COMMAND] })

async function editAntigravity(target: Target, remove: boolean): Promise<boolean> {
  const text = await readDocument(target.path)
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalid(target, "expected a JSON object")
  const group = findNodeAtLocation(tree, ["ttt"])
  if (remove) {
    if (group === undefined) return false
    await writeDocument(target.path, removeProperty(text, tree, "ttt"))
    return true
  }
  if (group !== undefined && JSON.stringify(getNodeValue(group)) === ANTIGRAVITY_HOOK) return false
  const next = group === undefined
    ? insertProperty(text, tree, "ttt", ANTIGRAVITY_HOOK)
    : text.slice(0, group.offset) + ANTIGRAVITY_HOOK + text.slice(group.offset + group.length)
  await writeDocument(target.path, next)
  return true
}

async function editOpenCode(target: Target, remove: boolean, home: string): Promise<boolean> {
  const plugin = join(home, "opencode-plugin")
  const original = await readDocument(target.path)
  // Remove: drop our plugin entry. Add: drop only legacy entries, then add ours once.
  const isStale = (entry: string): boolean => (entry === plugin ? remove : LEGACY_PLUGIN.test(entry))
  let next = removePlugins(original, target, isStale, remove)
  if (!remove) {
    await cp(pluginDirectory(), plugin, { recursive: true }).catch((error: unknown) => {
      throw new CliError(`cannot copy the OpenCode plugin to ${plugin}: ${errorMessage(error)}; not changed`, 2)
    })
    next = addPlugin(next, target, plugin)
  }
  if (next === original) return false
  await writeDocument(target.path, next)
  return true
}

function pluginDirectory(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(directory, "opencode-plugin"))) return join(directory, "opencode-plugin")
    const parent = dirname(directory)
    if (parent === directory) throw new CliError("cannot locate the shipped OpenCode plugin; not changed", 2)
    directory = parent
  }
}

async function readDocument(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch(error) {
    if (isErrno(error, "ENOENT")) return "{}\n"
    throw new CliError(`cannot read ${path}: ${errorMessage(error)}`, 2)
  }
}

async function writeDocument(path: string, text: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, "utf8")
  } catch(error) {
    throw new CliError(`cannot write ${path}: ${errorMessage(error)}`, 2)
  }
}

function parseDocument(text: string, target: Target): Node {
  if (!target.jsonc) {
    try {
      JSON.parse(text)
    } catch(error) {
      throw invalid(target, errorMessage(error))
    }
  }
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: target.jsonc })
  if (tree === undefined || errors[0] !== undefined) {
    const detail = errors[0] === undefined ? "empty document" : `${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`
    throw invalid(target, detail)
  }
  return tree
}

function invalid(target: Target, detail: string): CliError {
  return new CliError(`${target.path}: ${detail}; not changed`, 2)
}

function addHook(text: string, target: Target, { event, hook }: HookEntry): string {
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalid(target, "expected a JSON object")
  const entry = JSON.stringify({ hooks: [hook] })
  if (findHook(tree, event, hook.command) !== undefined) return text

  const hooks = findNodeAtLocation(tree, ["hooks"])
  if (hooks === undefined) return insertProperty(text, tree, "hooks", `{${JSON.stringify(event)}: [${entry}]}`)
  if (hooks.type !== "object") throw invalid(target, "hooks must be an object")
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list === undefined) return insertProperty(text, hooks, event, `[${entry}]`)
  if (list.type !== "array") throw invalid(target, `hooks.${event} must be an array`)
  return insertChild(text, list, entry)
}

function removeHook(text: string, target: Target, { event, hook: { command } }: HookEntry): string {
  let current = text
  for (;;) {
    const tree = parseDocument(current, target)
    const list = findNodeAtLocation(tree, ["hooks", event])
    if (list === undefined || list.type !== "array") break
    const matcher = list.children?.find((item) =>
      findNodeAtLocation(item, ["hooks"])?.children?.some((hook) => findNodeAtLocation(hook, ["command"])?.value === command),
    )
    if (matcher === undefined) break
    const hooks = findNodeAtLocation(matcher, ["hooks"])
    const hook = hooks?.children?.find((item) => findNodeAtLocation(item, ["command"])?.value === command)
    if (hooks !== undefined && hook !== undefined && (hooks.children?.length ?? 0) > 1) current = removeChild(current, hooks, hook)
    else current = removeChild(current, list, matcher)
  }

  let tree = parseDocument(current, target)
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list !== undefined && isEmpty(list)) {
    const hooks = findNodeAtLocation(tree, ["hooks"])
    if (hooks !== undefined) current = removeProperty(current, hooks, event)
    tree = parseDocument(current, target)
    const after = findNodeAtLocation(tree, ["hooks"])
    if (after !== undefined && isEmpty(after)) current = removeProperty(current, tree, "hooks")
  }
  return current
}

function findHook(tree: Node, event: string, command: string): Node | undefined {
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list?.type !== "array") return undefined
  for (const matcher of list.children ?? []) {
    for (const hook of findNodeAtLocation(matcher, ["hooks"])?.children ?? []) {
      if (findNodeAtLocation(hook, ["command"])?.value === command) return hook
    }
  }
  return undefined
}

function addPlugin(text: string, target: Target, plugin: string): string {
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalid(target, "expected a JSON object")
  const entry = JSON.stringify({ package: plugin })
  const list = findNodeAtLocation(tree, ["plugins"])
  if (list === undefined) return insertProperty(text, tree, "plugins", JSON.stringify([{ package: plugin }]))
  if (list.type !== "array") throw invalid(target, "plugins must be an array")
  if ((list.children ?? []).some((item) => pluginEntry(item) === plugin)) return text
  return insertChild(text, list, entry)
}

const LEGACY_PLUGIN = /[\\/](?:@tasarren[\\/]ttt|packages[\\/]cli)[\\/]opencode-plugin[\\/]?$/

function removePlugins(text: string, target: Target, matches: (entry: string) => boolean, dropEmpty: boolean): string {
  let current = text
  for (;;) {
    const tree = parseDocument(current, target)
    const list = findNodeAtLocation(tree, ["plugins"])
    if (list === undefined || list.type !== "array") break
    const entry = (list.children ?? []).find((item) => {
      const value = pluginEntry(item)
      return value !== undefined && matches(value)
    })
    if (entry === undefined) break
    current = removeChild(current, list, entry)
  }

  const tree = parseDocument(current, target)
  const list = findNodeAtLocation(tree, ["plugins"])
  if (dropEmpty && list !== undefined && isEmpty(list)) current = removeProperty(current, tree, "plugins")
  return current
}

function pluginEntry(node: Node): string | undefined {
  const value = node.type === "string" ? node.value : findNodeAtLocation(node, ["package"])?.value
  return typeof value === "string" ? value : undefined
}

function isEmpty(node: Node): boolean {
  return (node.children ?? []).length === 0
}

function insertChild(text: string, parent: Node, value: string): string {
  const close = parent.offset + parent.length - 1
  const children = parent.children ?? []
  if (children.length === 0) return text.slice(0, parent.offset + 1) + value + text.slice(close)
  const last = children[children.length - 1]!
  const end = last.offset + last.length
  return text.slice(0, end) + "," + insertionPrefix(text, last) + value + text.slice(end)
}

function insertionPrefix(text: string, last: Node): string {
  const lineStart = text.lastIndexOf("\n", last.offset - 1) + 1
  const lead = text.slice(lineStart, last.offset)
  return lead.length > 0 && /^\s*$/.test(lead) ? `\n${lead}` : " "
}

function insertProperty(text: string, object: Node, key: string, value: string): string {
  return insertChild(text, object, `${JSON.stringify(key)}: ${value}`)
}

function removeProperty(text: string, object: Node, key: string): string {
  const property = (object.children ?? []).find((item) => item.children?.[0]?.value === key)
  return property === undefined ? text : removeChild(text, object, property)
}

function removeChild(text: string, parent: Node, child: Node): string {
  const children = parent.children ?? []
  const index = children.findIndex((item) => item.offset === child.offset)
  const next = children[index + 1]
  const previous = children[index - 1]
  const end = child.offset + child.length
  if (next !== undefined) {
    const comma = skipTrivia(text, end, next.offset)
    return text.slice(0, child.offset) + text.slice(text[comma] === "," ? comma + 1 : end)
  }
  if (previous !== undefined) {
    const previousEnd = previous.offset + previous.length
    const comma = text.lastIndexOf(",", child.offset - 1)
    return text.slice(0, comma >= previousEnd ? comma : child.offset) + text.slice(end)
  }
  return text.slice(0, child.offset) + text.slice(end)
}

function skipTrivia(text: string, at: number, end: number): number {
  while (at < end) {
    const char = text[at]
    if (char !== undefined && /\s/.test(char)) {
      at += 1
      continue
    }
    if (char === "/" && text[at + 1] === "/") {
      const newline = text.indexOf("\n", at + 2)
      at = newline < 0 ? end : newline + 1
      continue
    }
    if (char === "/" && text[at + 1] === "*") {
      const close = text.indexOf("*/", at + 2)
      at = close < 0 ? end : close + 2
      continue
    }
    break
  }
  return at
}

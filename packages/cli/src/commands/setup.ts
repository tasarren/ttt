import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { isErrno } from "@ttt/board"
import { findNodeAtLocation, getNodeValue, parseTree, printParseErrorCode } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"

import { parseCommandArgs } from "../args.ts"
import { CliError, errorMessage, usageError } from "../cli-error.ts"
import { daemonHome, setupPaths, wakePath } from "../settings.ts"
import type { SetupPaths } from "../settings.ts"

const HARNESSES = ["claude", "codex", "opencode", "antigravity"] as const
type Harness = (typeof HARNESSES)[number]

const USAGE = "usage: ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]"
const execFileAsync = promisify(execFile)
const HOOK_TIMEOUT = 20
const END_TIMEOUT = 3

interface Target {
  path: string
  /** OpenCode reads JSONC; Claude and Codex hook files are strict JSON. */
  jsonc: boolean
}

/** One hook entry ttt owns under `hooks.<event>`, found again by its command. */
interface HookEntry {
  event: string
  hook: { type: "command"; command: string; timeout: number; asyncRewake?: true }
}

/** The prompt notice hook; Claude also gets the wake hooks (REQ-41): watch its trigger, then wake on change. */
function hookEntries(harness: "claude" | "codex"): HookEntry[] {
  const entry = (event: string, command: string, asyncRewake?: true): HookEntry =>
    ({ event, hook: { type: "command", command, timeout: HOOK_TIMEOUT, ...(asyncRewake ? { asyncRewake } : {}) } })
  const prompt = entry("UserPromptSubmit", `ttt hook ${harness}`)
  // SessionStart (new, resumed, cleared chat) rejoins a resumed chat and labels its pane. Codex gets no SessionEnd:
  // it fires about a minute after a quit while the thread stays wakeable, and could clear a newer chat's label.
  if (harness === "codex") return [prompt, entry("SessionStart", "ttt hook codex --start")]
  // SessionEnd ends only this chat's binding; Claude waits for it while closing, so it gets a short timeout.
  const end: HookEntry = { event: "SessionEnd", hook: { type: "command", command: "ttt hook claude --end", timeout: END_TIMEOUT } }
  return [prompt, entry("SessionStart", "ttt hook claude --watch"), entry("FileChanged", "ttt hook claude --wake", true), end]
}

/**
 * `ttt setup [HARNESS] [--project] [--remove]`: add or remove only the TTT entries in a harness file.
 * No harness means every installed one, or all four with `--project`.
 * `claude --remove` also deletes the wake trigger folder `<TTT_HOME>/wake/`.
 */
export async function setup(argv: string[], paths: SetupPaths = setupPaths(), home: string = daemonHome()): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const { values, positionals } = parseCommandArgs(argv, {
    project: { type: "boolean", default: false },
    remove: { type: "boolean", default: false },
  })
  const [name, ...extra] = positionals
  if (extra.length > 0 || name !== undefined && !isHarness(name)) throw usageError(USAGE)
  // --project writes at this checkout's top folder wherever in it it runs: a worktree's harnesses read the worktree's files.
  const scope = values.project ? { ...paths, cwd: await checkoutRoot(paths.cwd) } : paths
  if (name !== undefined) {
    const { path, changed } = await apply(name, values.project, values.remove, scope, home)
    process.stdout.write(changed ? `updated ${path}\n` : "unchanged\n")
    if (changed && name === "codex" && !values.remove) process.stdout.write("run /hooks in Codex once to trust the TTT hook\n")
    return
  }
  // No harness: every harness in the project, or each one whose user config folder exists.
  for (const harness of HARNESSES) {
    if (!values.project && !existsSync(userFolder(harness, paths))) {
      process.stdout.write(`skipped ${harness}: not installed\n`)
      continue
    }
    const { path, changed } = await apply(harness, values.project, values.remove, scope, home)
    process.stdout.write(`${changed ? "updated" : "unchanged"} ${path}\n`)
    if (changed && harness === "codex" && !values.remove) process.stdout.write("run /hooks in Codex once to trust the TTT hook\n")
  }
}

async function apply(name: Harness, project: boolean, remove: boolean, paths: SetupPaths, home: string): Promise<{ path: string; changed: boolean }> {
  const target = targetFor(name, project, paths)
  const changed = name === "opencode" ? await editOpenCode(target, remove, home)
    : name === "antigravity" ? await editAntigravity(target, remove)
      : await editHooks(target, name, remove)
  if (name === "claude" && remove) await rm(wakePath(home), { recursive: true, force: true })
  return { path: target.path, changed }
}

/** The folder whose presence means the harness is installed for this user. */
function userFolder(harness: Harness, paths: SetupPaths): string {
  switch (harness) {
    case "claude": return join(paths.home, ".claude")
    case "codex": return paths.codexHome
    case "opencode": return paths.opencodeConfig === undefined ? join(paths.xdgConfigHome, "opencode") : dirname(paths.opencodeConfig)
    case "antigravity": return join(paths.home, ".gemini")
  }
}

async function checkoutRoot(cwd: string): Promise<string> {
  return (await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd }).then(({ stdout }) => stdout.trim(), () => "")) || cwd
}

function isHarness(value: string): value is Harness {
  return (HARNESSES as readonly string[]).includes(value)
}

function targetFor(harness: Harness, project: boolean, paths: SetupPaths): Target {
  if (harness === "claude") {
    return { path: join(project ? paths.cwd : paths.home, ".claude", "settings.json"), jsonc: false }
  }
  if (harness === "codex") {
    return { path: join(project ? join(paths.cwd, ".codex") : paths.codexHome, "hooks.json"), jsonc: false }
  }
  if (harness === "antigravity") {
    return { path: project ? join(paths.cwd, ".agents", "hooks.json") : join(paths.home, ".gemini", "config", "hooks.json"), jsonc: false }
  }
  if (!project && paths.opencodeConfig !== undefined) return { path: paths.opencodeConfig, jsonc: true }
  const directory = project ? paths.cwd : join(paths.xdgConfigHome, "opencode")
  return { path: opencodeFile(directory), jsonc: true }
}

/** OpenCode loads both names; its own updater writes `.jsonc` when neither exists and prefers it when both do. */
function opencodeFile(directory: string): string {
  const jsonc = join(directory, "opencode.jsonc")
  const json = join(directory, "opencode.json")
  if (existsSync(jsonc)) return jsonc
  return existsSync(json) ? json : jsonc
}

async function editHooks(target: Target, harness: "claude" | "codex", remove: boolean): Promise<boolean> {
  const { text } = await read(target.path)
  let next = text
  for (const entry of hookEntries(harness)) next = remove ? removeHook(next, target, entry) : addHook(next, target, entry)
  if (next === text) return false
  await write(target.path, next)
  return true
}

/**
 * Antigravity hooks are named groups; ttt owns the `ttt` group: PreInvocation and Stop, one `ttt hook antigravity`
 * each (the command reads `hookEventName`). A group of an earlier setup is replaced in place.
 */
const ANTIGRAVITY_HOOK = JSON.stringify(Object.fromEntries(["PreInvocation", "Stop"].map((event) => [event, [{ type: "command", command: "ttt hook antigravity", timeout: HOOK_TIMEOUT }]])))

async function editAntigravity(target: Target, remove: boolean): Promise<boolean> {
  const { text } = await read(target.path)
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw shape(target, "expected a JSON object")
  const group = findNodeAtLocation(tree, ["ttt"])
  if (remove) {
    if (group === undefined) return false
    await write(target.path, removeProperty(text, tree, "ttt"))
    return true
  }
  if (group !== undefined && JSON.stringify(getNodeValue(group)) === ANTIGRAVITY_HOOK) return false
  await write(target.path, group === undefined ? insertProperty(text, tree, "ttt", ANTIGRAVITY_HOOK)
    : text.slice(0, group.offset) + ANTIGRAVITY_HOOK + text.slice(group.offset + group.length))
  return true
}

/**
 * The entry names a copy in `<TTT_HOME>/opencode-plugin`: the package path changes with every global install,
 * and OpenCode fails to start on a missing plugin. Entries of earlier setups (package paths) are replaced.
 * ponytail: the copy is refreshed only by `ttt setup opencode`; the plugin only runs `ttt hook`, so it rarely changes.
 * Both scopes share the copy, so `--remove` leaves it in place.
 */
async function editOpenCode(target: Target, remove: boolean, home: string): Promise<boolean> {
  const plugin = join(home, "opencode-plugin")
  const { text } = await read(target.path)
  let next = removePlugins(text, target, (entry) => entry === plugin ? remove : LEGACY_PLUGIN.test(entry), remove)
  if (!remove) {
    await cp(pluginDirectory(), plugin, { recursive: true }).catch((error: unknown) => { throw new CliError(`cannot copy the OpenCode plugin to ${plugin}: ${errorMessage(error)}; not changed`, 2) })
    next = addPlugin(next, target, plugin)
  }
  if (next === text) return false
  await write(target.path, next)
  return true
}

/** The plugin directory ships beside the package's dist or src directory, whichever this module runs from. */
function pluginDirectory(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(directory, "opencode-plugin"))) return join(directory, "opencode-plugin")
    const parent = dirname(directory)
    if (parent === directory) throw new CliError("cannot locate the shipped OpenCode plugin; not changed", 2)
    directory = parent
  }
}

async function read(path: string): Promise<{ text: string }> {
  try {
    return { text: await readFile(path, "utf8") }
  } catch(error) {
    if (isErrno(error, "ENOENT")) return { text: "{}\n" }
    throw new CliError(`cannot read ${path}: ${errorMessage(error)}`, 2)
  }
}

async function write(path: string, text: string): Promise<void> {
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

function shape(target: Target, detail: string): CliError {
  return new CliError(`${target.path}: ${detail}; not changed`, 2)
}

function addHook(text: string, target: Target, { event, hook }: HookEntry): string {
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw shape(target, "expected a JSON object")
  const entry = JSON.stringify({ hooks: [hook] })
  if (findHook(tree, event, hook.command) !== undefined) return text

  const hooks = findNodeAtLocation(tree, ["hooks"])
  if (hooks === undefined) return insertProperty(text, tree, "hooks", `{${JSON.stringify(event)}: [${entry}]}`)
  if (hooks.type !== "object") throw shape(target, "hooks must be an object")
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list === undefined) return insertProperty(text, hooks, event, `[${entry}]`)
  if (list.type !== "array") throw shape(target, `hooks.${event} must be an array`)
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
  if (tree.type !== "object") throw shape(target, "expected a JSON object")
  const entry = JSON.stringify({ package: plugin })
  const list = findNodeAtLocation(tree, ["plugins"])
  if (list === undefined) return insertProperty(text, tree, "plugins", JSON.stringify([{ package: plugin }]))
  if (list.type !== "array") throw shape(target, "plugins must be an array")
  if ((list.children ?? []).some((item) => pluginEntry(item) === plugin)) return text
  return insertChild(text, list, entry)
}

/** A plugin entry an earlier `ttt setup opencode` wrote: the shipped directory inside the package or the checkout. */
const LEGACY_PLUGIN = /[\\/](?:@tasarren[\\/]ttt|packages[\\/]cli)[\\/]opencode-plugin[\\/]?$/

/** Removes every plugin entry `matches` selects; `dropEmpty` also removes a `plugins` list left empty. */
function removePlugins(text: string, target: Target, matches: (entry: string) => boolean, dropEmpty: boolean): string {
  let current = text
  for (;;) {
    const tree = parseDocument(current, target)
    const list = findNodeAtLocation(tree, ["plugins"])
    if (list === undefined || list.type !== "array") break
    const entry = (list.children ?? []).find((item) => { const value = pluginEntry(item); return value !== undefined && matches(value) })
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

/** Insert one child before the closing brace or bracket, preserving every existing byte. */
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

/** Remove one child and the comma that joins it, leaving comments and every other byte. */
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

/** Skip whitespace and comments so a comma check never lands inside either. */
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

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
  CommandGroup,
  errorMessage,
  isErrno,
  parseCommandArgs,
  usageError,
  wakePath,
} from "@ttt/core"
import type { CommandContext, CommandDef, SetupPaths } from "@ttt/core"

const HARNESSES = ["claude", "codex", "opencode", "antigravity"] as const
type SetupHarness = (typeof HARNESSES)[number]

const USAGE = "usage: ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]"
const execFileAsync = promisify(execFile)
const HOOK_TIMEOUT = 20
const END_TIMEOUT = 3

interface Target {
  path: string
  /** OpenCode reads JSONC; Claude and Codex hook files are strict JSON. */
  jsonc: boolean
}

interface HookEntry {
  event: string
  hook: { type: "command"; command: string; timeout: number; asyncRewake?: true }
}

function hookEntries(harness: "claude" | "codex"): HookEntry[] {
  const entry = (event: string, command: string, asyncRewake?: true): HookEntry =>
    ({ event, hook: { type: "command", command, timeout: HOOK_TIMEOUT, ...(asyncRewake ? { asyncRewake } : {}) } })
  const prompt = entry("UserPromptSubmit", `ttt hook ${harness}`)
  if (harness === "codex") return [prompt, entry("SessionStart", "ttt hook codex --start")]
  const end: HookEntry = { event: "SessionEnd", hook: { type: "command", command: "ttt hook claude --end", timeout: END_TIMEOUT } }
  return [prompt, entry("SessionStart", "ttt hook claude --watch"), entry("FileChanged", "ttt hook claude --wake", true), end]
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

/**
 * `ttt setup [HARNESS] [--project] [--remove]`: add or remove only the TTT entries in a harness file.
 * No harness means every installed one, or all four with `--project`.
 * `claude --remove` also deletes the wake trigger folder `<TTT_HOME>/wake/`.
 */
export async function setup(
  argv: string[],
  paths: SetupPaths,
  home: string,
  stdout: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout.write(`${USAGE}\n`)
    return
  }
  const { values, positionals } = parseCommandArgs(argv, {
    project: { type: "boolean", default: false },
    remove: { type: "boolean", default: false },
  })
  const [name, ...extra] = positionals
  if (extra.length > 0 || (name !== undefined && !isHarness(name))) throw usageError(USAGE)
  const scope = values.project ? { ...paths, cwd: await checkoutRoot(paths.cwd) } : paths
  if (name !== undefined) {
    const { path, changed } = await apply(name, values.project, values.remove, scope, home)
    stdout.write(changed ? `updated ${path}\n` : "unchanged\n")
    if (changed && name === "codex" && !values.remove) stdout.write("run /hooks in Codex once to trust the TTT hook\n")
    return
  }
  for (const harness of HARNESSES) {
    if (!values.project && !existsSync(userFolder(harness, paths))) {
      stdout.write(`skipped ${harness}: not installed\n`)
      continue
    }
    const { path, changed } = await apply(harness, values.project, values.remove, scope, home)
    stdout.write(`${changed ? "updated" : "unchanged"} ${path}\n`)
    if (changed && harness === "codex" && !values.remove) stdout.write("run /hooks in Codex once to trust the TTT hook\n")
  }
}

export function createSetupCommand(resolvePaths?: (ctx: CommandContext) => SetupPaths): CommandDef {
  return {
    name: "setup",
    summary: "Install or remove TTT hooks/plugins for Claude, Codex, OpenCode, or Antigravity",
    usage: USAGE,
    group: CommandGroup.Admin,
    needsIdentity: false,
    async run(argv: string[], ctx: CommandContext): Promise<void> {
      const paths = resolvePaths ? resolvePaths(ctx) : defaultSetupPaths(ctx)
      await setup(argv, paths, ctx.settings.home, ctx.stdout)
    },
  }
}

export const setupCommand: CommandDef = createSetupCommand()

async function apply(
  name: SetupHarness,
  project: boolean,
  remove: boolean,
  paths: SetupPaths,
  home: string,
): Promise<{ path: string; changed: boolean }> {
  const target = targetFor(name, project, paths)
  const changed = name === "opencode"
    ? await editOpenCode(target, remove, home)
    : name === "antigravity"
      ? await editAntigravity(target, remove)
      : await editHooks(target, name, remove)
  if (name === "claude" && remove) await rm(wakePath(home), { recursive: true, force: true })
  return { path: target.path, changed }
}

function userFolder(harness: SetupHarness, paths: SetupPaths): string {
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

function isHarness(value: string): value is SetupHarness {
  return (HARNESSES as readonly string[]).includes(value)
}

function targetFor(harness: SetupHarness, project: boolean, paths: SetupPaths): Target {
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

const ANTIGRAVITY_HOOK = JSON.stringify(
  Object.fromEntries(["PreInvocation", "Stop"].map((event) => [event, [{ type: "command", command: "ttt hook antigravity", timeout: HOOK_TIMEOUT }]])),
)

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
  await write(
    target.path,
    group === undefined
      ? insertProperty(text, tree, "ttt", ANTIGRAVITY_HOOK)
      : text.slice(0, group.offset) + ANTIGRAVITY_HOOK + text.slice(group.offset + group.length),
  )
  return true
}

async function editOpenCode(target: Target, remove: boolean, home: string): Promise<boolean> {
  const plugin = join(home, "opencode-plugin")
  const { text } = await read(target.path)
  let next = removePlugins(text, target, (entry) => entry === plugin ? remove : LEGACY_PLUGIN.test(entry), remove)
  if (!remove) {
    await cp(pluginDirectory(), plugin, { recursive: true }).catch((error: unknown) => {
      throw new CliError(`cannot copy the OpenCode plugin to ${plugin}: ${errorMessage(error)}; not changed`, 2)
    })
    next = addPlugin(next, target, plugin)
  }
  if (next === text) return false
  await write(target.path, next)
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

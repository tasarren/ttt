import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

import { findNodeAtLocation, parseTree, printParseErrorCode } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"

import { CliError, errorMessage, isErrno } from "@ttt/core"

import { HOOK_TIMEOUT_SECONDS } from "./adapter.ts"
import type { HookEntry, SetupFileTarget } from "./adapter.ts"

export function hookEntry(
  event: string,
  command: string,
  timeout = HOOK_TIMEOUT_SECONDS,
  asyncRewake = false,
): HookEntry {
  return { event, hook: { type: "command", command, timeout, ...(asyncRewake ? { asyncRewake: true as const } : {}) } }
}

export async function editHooks(target: SetupFileTarget, entries: HookEntry[], remove: boolean): Promise<boolean> {
  const original = await readDocument(target.path)
  let next = original
  for (const entry of entries) {
    next = remove ? removeHook(next, target, entry) : addHook(next, target, entry)
  }
  if (next === original) return false
  await writeDocument(target.path, next)
  return true
}

export async function readDocument(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch(error) {
    if (isErrno(error, "ENOENT")) return "{}\n"
    throw new CliError(`cannot read ${path}: ${errorMessage(error)}`, 2)
  }
}

export async function writeDocument(path: string, text: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, "utf8")
  } catch(error) {
    throw new CliError(`cannot write ${path}: ${errorMessage(error)}`, 2)
  }
}

export function parseDocument(text: string, target: SetupFileTarget): Node {
  if (!target.jsonc) {
    try {
      JSON.parse(text)
    } catch(error) {
      throw invalidDocument(target, errorMessage(error))
    }
  }
  const errors: ParseError[] = []
  const tree = parseTree(text, errors, { allowTrailingComma: target.jsonc })
  if (tree === undefined || errors[0] !== undefined) {
    const detail = errors[0] === undefined
      ? "empty document"
      : `${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`
    throw invalidDocument(target, detail)
  }
  return tree
}

export function invalidDocument(target: SetupFileTarget, detail: string): CliError {
  return new CliError(`${target.path}: ${detail}; not changed`, 2)
}

export function isEmptyNode(node: Node): boolean {
  return (node.children ?? []).length === 0
}

export function insertChild(text: string, parent: Node, value: string): string {
  const close = parent.offset + parent.length - 1
  const children = parent.children ?? []
  if (children.length === 0) return text.slice(0, parent.offset + 1) + value + text.slice(close)
  const last = children[children.length - 1]!
  const end = last.offset + last.length
  return text.slice(0, end) + "," + insertionPrefix(text, last) + value + text.slice(end)
}

export function insertProperty(text: string, object: Node, key: string, value: string): string {
  return insertChild(text, object, `${JSON.stringify(key)}: ${value}`)
}

export function removeProperty(text: string, object: Node, key: string): string {
  const property = (object.children ?? []).find((item) => item.children?.[0]?.value === key)
  return property === undefined ? text : removeChild(text, object, property)
}

export function removeChild(text: string, parent: Node, child: Node): string {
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

export function existingOrDefault(first: string, fallback: string): string {
  if (existsSync(first)) return first
  return existsSync(fallback) ? fallback : first
}

function addHook(text: string, target: SetupFileTarget, { event, hook }: HookEntry): string {
  const tree = parseDocument(text, target)
  if (tree.type !== "object") throw invalidDocument(target, "expected a JSON object")
  const entry = JSON.stringify({ hooks: [hook] })
  if (findHook(tree, event, hook.command) !== undefined) return text

  const hooks = findNodeAtLocation(tree, ["hooks"])
  if (hooks === undefined) return insertProperty(text, tree, "hooks", `{${JSON.stringify(event)}: [${entry}]}`)
  if (hooks.type !== "object") throw invalidDocument(target, "hooks must be an object")
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list === undefined) return insertProperty(text, hooks, event, `[${entry}]`)
  if (list.type !== "array") throw invalidDocument(target, `hooks.${event} must be an array`)
  return insertChild(text, list, entry)
}

function removeHook(text: string, target: SetupFileTarget, { event, hook: { command } }: HookEntry): string {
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
    if (hooks !== undefined && hook !== undefined && (hooks.children?.length ?? 0) > 1) {
      current = removeChild(current, hooks, hook)
    } else {
      current = removeChild(current, list, matcher)
    }
  }

  let tree = parseDocument(current, target)
  const list = findNodeAtLocation(tree, ["hooks", event])
  if (list !== undefined && isEmptyNode(list)) {
    const hooks = findNodeAtLocation(tree, ["hooks"])
    if (hooks !== undefined) current = removeProperty(current, hooks, event)
    tree = parseDocument(current, target)
    const after = findNodeAtLocation(tree, ["hooks"])
    if (after !== undefined && isEmptyNode(after)) current = removeProperty(current, tree, "hooks")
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

function insertionPrefix(text: string, last: Node): string {
  const lineStart = text.lastIndexOf("\n", last.offset - 1) + 1
  const lead = text.slice(lineStart, last.offset)
  return lead.length > 0 && /^\s*$/.test(lead) ? `\n${lead}` : " "
}

function skipTrivia(text: string, position: number, end: number): number {
  let cursor = position
  while (cursor < end) {
    const char = text[cursor]
    if (char !== undefined && /\s/.test(char)) {
      cursor += 1
      continue
    }
    if (char === "/" && text[cursor + 1] === "/") {
      const newline = text.indexOf("\n", cursor + 2)
      cursor = newline < 0 ? end : newline + 1
      continue
    }
    if (char === "/" && text[cursor + 1] === "*") {
      const close = text.indexOf("*/", cursor + 2)
      cursor = close < 0 ? end : close + 2
      continue
    }
    break
  }
  return cursor
}

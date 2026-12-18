import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import { assertName, canonicalJson, checkName, CliError, isErrno } from "@ttt/core"
import { parse, printParseErrorCode } from "jsonc-parser"
import type { ParseError } from "jsonc-parser"
import { z } from "zod"

const PaneSourceSchema = z.enum(["process", "tree"])

const LayoutPaneSchema = z.strictObject({
  command: z.string().min(1).nullable().optional(),
  agent: z.union([z.boolean(), z.string().min(1)]).optional(),
  title: z.string().min(1).optional(),
  harness: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  source: PaneSourceSchema.optional(),
})

const LayoutWindowSchema = z.strictObject({
  name: z.string().min(1),
  layout: z.string().min(1).optional(),
  panes: z.array(z.unknown()).optional(),
})

const LayoutRootSchema = z.strictObject({
  version: z.literal(1),
  session: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  windows: z.array(z.unknown()).min(1),
})

/** A stored session shape: `~/.ttt/layouts/<name>.jsonc`, hand-editable. */
export interface Layout {
  version: 1
  /** The session it was saved from; informational, ignored by restore. */
  session?: string
  /** Default working directory; relative pane cwds resolve against it. */
  cwd?: string
  profile: string
  windows: readonly LayoutWindow[]
}

export interface LayoutWindow {
  name: string
  /** A tmux `#{window_layout}` string; `panes.length` must equal its cell count. Absent means one pane. */
  layout?: string
  /** In `pane_index` order. */
  panes: readonly LayoutPane[]
}

export interface LayoutPane {
  /** Shell command line; `null` is a plain shell. */
  command: string | null
  /**
   * A name: an agent registered under it. `true`: shorthand for an agent named like the window.
   * Absent or `false`: a plain pane with no agent.
   */
  agent?: boolean | string
  /** Helper-pane title (`@ttt_title`); never together with `agent`. */
  title?: string
  /** The harness ttt started here (`@ttt_harness`); validated against the declared harnesses. */
  harness?: string
  cwd?: string
  /** The launch line came from the pane's process tree or foreground process, not from ttt; check before restoring. */
  source?: "process" | "tree"
}

/** A validated layout record ready for the DB: exact source bytes plus the canonical parsed model. */
export interface LayoutRecord {
  version: 1
  content: string
  data: string
  sourceSession?: string
}

/** Cohesive codec for parsing, validating, recording, and serializing JSONC tmux layouts. */
export class LayoutCodec {
  /** Validate JSONC text and keep it byte-exact while deriving the canonical model. */
  toRecord(text: string, file: string): LayoutRecord {
    const layout = this.parse(text, file)
    return {
      version: 1,
      content: text,
      data: canonicalJson(layout),
      ...(layout.session === undefined ? {} : { sourceSession: layout.session }),
    }
  }

  serialize(layout: Layout): string {
    return `${JSON.stringify(layout, null, 2)}\n`
  }

  /** Strict: unknown keys, wrong types, duplicate window names, and pane/cell mismatches are exit-2 errors naming the path. */
  parse(text: string, file: string): Layout {
    const errors: ParseError[] = []
    const rawLayout: unknown = parse(text, errors, { allowTrailingComma: true })
    if (errors[0]) throw new CliError(`${file}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`, 2)

    const parsedRoot = LayoutRootSchema.safeParse(rawLayout)
    if (!parsedRoot.success) {
      throwLayoutSchemaError(parsedRoot.error, file, "layout")
    }

    const root = parsedRoot.data
    const windows = root.windows.map((rawWindow, index) => parseWindow(rawWindow, file, `windows[${index}]`))
    const seenWindowNames = new Set<string>()
    for (const windowEntry of windows) {
      if (seenWindowNames.has(windowEntry.name)) {
        throw new CliError(`${file}: window name ${windowEntry.name} appears twice`, 2)
      }
      seenWindowNames.add(windowEntry.name)
    }

    return {
      version: 1,
      ...(root.session !== undefined ? { session: root.session } : {}),
      ...(root.cwd !== undefined ? { cwd: expandHome(root.cwd) } : {}),
      profile: root.profile ?? "agents",
      windows,
    }
  }
}

/** Publish exact saved/imported text to a user path; refuse an existing destination without `force`. */
export async function writeExportedText(path: string, content: string, options: { force: boolean }): Promise<void> {
  if (!options.force && await exists(path)) throw new CliError(`${path} already exists; pass --force to overwrite`, 2)
  const temporary = `${path}.tmp.${process.pid}`
  try {
    await writeFile(temporary, content, "utf8")
    await rename(temporary, path)
  } catch(error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch(error) {
    if (isErrno(error, "ENOENT")) return false
    throw error
  }
}

function throwLayoutSchemaError(error: z.ZodError, file: string, sectionPath: string): never {
  const issue = error.issues[0]
  if (issue?.code === "unrecognized_keys") {
    const unknownKey = issue.keys[0] ?? ""
    throw new CliError(`${file}: unknown key ${sectionPath}.${unknownKey}`, 2)
  }
  const field = issue?.path[0]
  if (typeof field !== "string") {
    throw new CliError(`${file}: ${sectionPath} must be an object`, 2)
  }
  if (sectionPath === "layout") {
    if (field === "version") throw new CliError(`${file}: version must be 1`, 2)
    if (field === "windows") throw new CliError(`${file}: windows must be a non-empty array`, 2)
    throw new CliError(`${file}: ${field} must be a non-empty string`, 2)
  }
  if (field === "name") throw new CliError(`${file}: ${sectionPath}.name is required`, 2)
  if (field === "command") throw new CliError(`${file}: ${sectionPath}.command must be a non-empty string or null`, 2)
  if (field === "agent") throw new CliError(`${file}: ${sectionPath}.agent must be true, false, or an agent name`, 2)
  if (field === "source") throw new CliError(`${file}: ${sectionPath}.source may only be "process" or "tree"`, 2)
  throw new CliError(`${file}: ${sectionPath}.${field} must be a non-empty string`, 2)
}

function parseWindow(rawWindow: unknown, file: string, windowPath: string): LayoutWindow {
  if (typeof rawWindow === "object" && rawWindow !== null && "harness" in rawWindow) {
    throw new CliError(`${file}: ${windowPath}.harness moved to ${windowPath}.panes[j].harness (the pane that runs it)`, 2)
  }

  const parsedWindow = LayoutWindowSchema.safeParse(rawWindow)
  if (!parsedWindow.success) {
    throwLayoutSchemaError(parsedWindow.error, file, windowPath)
  }

  const windowData = parsedWindow.data
  checkName(() => { assertName(windowData.name, `${windowPath}.name`) }, file)

  // `{ "name": "LEAD" }` is the one-agent shorthand: one shell pane with an agent named LEAD.
  // A window that lists panes and marks none is built with no agent.
  const panes = windowData.panes !== undefined && windowData.panes.length > 0
    ? windowData.panes.map((rawPane, index) => parsePane(rawPane, file, `${windowPath}.panes[${index}]`))
    : [{ command: null, agent: true }]

  // `agent: true` is shorthand for an agent named like the window; one name seats one pane.
  const namedAgents = panes.flatMap((pane) => (
    pane.agent === true ? [windowData.name] : typeof pane.agent === "string" ? [pane.agent] : []
  ))
  const duplicateAgent = namedAgents.find((agent, index) => namedAgents.indexOf(agent) !== index)
  if (duplicateAgent !== undefined) {
    throw new CliError(`${file}: ${windowPath} seats agent ${JSON.stringify(duplicateAgent)} twice`, 2)
  }

  if (windowData.layout !== undefined) {
    const cells = layoutCellCount(windowData.layout)
    if (cells === undefined) {
      throw new CliError(`${file}: ${windowPath}.layout is not a tmux window_layout string`, 2)
    }
    if (cells !== panes.length) {
      throw new CliError(`${file}: ${windowPath}.panes has ${panes.length} entries but the layout has ${cells} cells`, 2)
    }
  } else if (panes.length > 1) {
    throw new CliError(`${file}: ${windowPath} has ${panes.length} panes but no layout string (save one with ttt tmux save)`, 2)
  }

  return {
    name: windowData.name,
    ...(windowData.layout !== undefined ? { layout: windowData.layout } : {}),
    panes,
  }
}

function parsePane(rawPane: unknown, file: string, panePath: string): LayoutPane {
  const parsedPane = LayoutPaneSchema.safeParse(rawPane)
  if (!parsedPane.success) {
    throwLayoutSchemaError(parsedPane.error, file, panePath)
  }

  const pane = parsedPane.data
  if (typeof pane.agent === "string") {
    checkName(() => { assertName(pane.agent as string, `${panePath}.agent`) }, file)
  }
  if (pane.title !== undefined && pane.agent !== undefined && pane.agent !== false) {
    throw new CliError(`${file}: ${panePath} is an agent pane and cannot carry a title`, 2)
  }

  return {
    command: pane.command ?? null,
    ...(pane.agent !== undefined ? { agent: pane.agent } : {}),
    ...(pane.title !== undefined ? { title: pane.title } : {}),
    ...(pane.harness !== undefined ? { harness: pane.harness } : {}),
    ...(pane.cwd !== undefined ? { cwd: pane.cwd } : {}),
    ...(pane.source !== undefined ? { source: pane.source } : {}),
  }
}

/**
 * Cells in a tmux `#{window_layout}`: every `WxH,X,Y,ID` leaf. Containers are `WxH,X,Y{...}`
 * or `[...]` and carry no id, so counting leaves is counting `,ID` tokens that are followed
 * by a separator or the end.
 */
function layoutCellCount(layout: string): number | undefined {
  const body = layout.replace(/^[0-9a-f]{4},/, "")
  if (!/^\d+x\d+,\d+,\d+/.test(body)) return undefined
  const leaves = body.match(/\d+x\d+,\d+,\d+,\d+(?=[,}\]]|$)/g)
  return leaves ? leaves.length : undefined
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path
}

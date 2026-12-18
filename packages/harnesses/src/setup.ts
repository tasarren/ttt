import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"

import { cliCommand, runCommand } from "@ttt/cli-kit"
import type { CommandDef } from "@ttt/cli-kit"
import { NATIVE_HARNESSES, usageError } from "@ttt/core"
import type { ChatKind, CommandContext, SetupPaths } from "@ttt/core"
import type { Command } from "commander"

import type { HarnessAdapter, HarnessSetupTarget } from "./adapter.ts"
import { AntigravityHarness } from "./antigravity/index.ts"
import { ClaudeHarness } from "./claude/index.ts"
import { CodexHarness } from "./codex/index.ts"
import { OpenCodeHarness } from "./opencode/index.ts"

const USAGE = "usage: ttt setup [claude|codex|opencode|antigravity] [--project] [--remove]"
const execFileAsync = promisify(execFile)

export type SetupPathResolver = (ctx: CommandContext) => SetupPaths

interface SetupOptions {
  project?: boolean
  remove?: boolean
}

type SetupHarness = (typeof NATIVE_HARNESSES)[number]

function isSetupHarness(value: string): value is SetupHarness {
  return (NATIVE_HARNESSES as readonly string[]).includes(value)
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
  const root = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd }).then(
    ({ stdout }) => stdout.trim(),
    () => "",
  )
  return root || cwd
}

function defaultTargets(): ReadonlyMap<ChatKind, HarnessSetupTarget> {
  const adapters: HarnessAdapter[] = [
    new ClaudeHarness(),
    new CodexHarness(),
    new OpenCodeHarness(),
    new AntigravityHarness(""),
  ]
  return new Map(adapters.map((adapter) => [adapter.kind, adapter.setupTarget]))
}

/**
 * `ttt setup [HARNESS] [--project] [--remove]`: add or remove only the TTT entries in a harness file.
 * No harness means every installed one, or all four with `--project`.
 * Delegates file paths, editing, cleanup, and hints to each harness adapter's `setupTarget`.
 */
export class HarnessSetup {
  private readonly resolvePaths: SetupPathResolver
  private readonly targets: ReadonlyMap<ChatKind, HarnessSetupTarget>

  constructor(
    resolvePaths: SetupPathResolver = defaultSetupPaths,
    adapters?: readonly HarnessAdapter[],
  ) {
    this.resolvePaths = resolvePaths
    this.targets = adapters === undefined
      ? defaultTargets()
      : new Map(adapters.map((adapter) => [adapter.kind, adapter.setupTarget]))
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
  async run(
    argv: string[],
    paths: SetupPaths,
    home: string,
    stdout: NodeJS.WritableStream = process.stdout,
  ): Promise<void> {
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
      const { path, changed, trustHint } = await this.apply(name, project, remove, scope, home)
      stdout.write(changed ? `updated ${path}\n` : "unchanged\n")
      if (changed && !remove && trustHint !== undefined) stdout.write(`${trustHint}\n`)
      return
    }
    for (const harness of NATIVE_HARNESSES) {
      const setupTarget = this.targets.get(harness)
      if (setupTarget === undefined) continue
      if (!project && !existsSync(setupTarget.userFolder(paths))) {
        stdout.write(`skipped ${harness}: not installed\n`)
        continue
      }
      const { path, changed, trustHint } = await this.apply(harness, project, remove, scope, home)
      stdout.write(`${changed ? "updated" : "unchanged"} ${path}\n`)
      if (changed && !remove && trustHint !== undefined) stdout.write(`${trustHint}\n`)
    }
  }

  private async apply(
    harness: SetupHarness,
    project: boolean,
    remove: boolean,
    paths: SetupPaths,
    home: string,
  ): Promise<{ path: string; changed: boolean; trustHint?: string }> {
    const setupTarget = this.targets.get(harness)
    if (setupTarget === undefined) throw usageError(USAGE)
    const target = setupTarget.target(project, paths)
    const changed = await setupTarget.edit(target, remove, home)
    if (remove) await setupTarget.afterRemove?.(home)
    return { path: target.path, changed, ...(setupTarget.trustHint === undefined ? {} : { trustHint: setupTarget.trustHint }) }
  }
}

export const setupCommand: CommandDef = new HarnessSetup().command

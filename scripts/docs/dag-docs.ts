import { readFile, readdir } from "node:fs/promises"
import path from "node:path"

interface PackageJson {
  name: string
  version: string
  description?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  bin?: Record<string, string>
}

interface PackageNode {
  dir: string
  name: string
  version: string
  description: string
  internalDeps: string[]
  externalDeps: string[]
  isBin: boolean
}

export interface DagDocsOutput {
  diagramMmd: string
  packagesMd: string
}

const PACKAGE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "@ttt/events": "Typed in-process EventBus and JSON envelopes; zero internal dependencies.",
  "@ttt/core": "Pure errors, constants, vocabularies, DTOs, event maps, and module contracts.",
  "@ttt/cli-kit": "Commander helpers and CommandDef, CommandScope, and CliModule contracts.",
  "@ttt/engine": "SQLite/Drizzle store, schema, migrations, backup/restore, and JSON import.",
  "@ttt/board": "Mailbox, thread, identity, wait, notice/delivery, and query operations.",
  "@ttt/daemon-client": "Framing, Unix socket and WebSocket transports, and durable recovery envelopes.",
  "@ttt/daemon": "Owner lock, guardian, workers, dispatch, scheduler, sweep, and WS listener.",
  "@ttt/harnesses": "Per-harness folders, wake delivery, route discovery, titles, presets, setup, and hook.",
  "@ttt/tmux": "Optional tmux module: adapter, verbs, layouts, subscribers, and binding provider.",
  "@ttt/cli": "Composition root and the only published `ttt` binary.",
}

/**
 * Generates the 10-package acyclic dependency diagram and package inventory table
 * from `packages/*\/package.json`.
 */
export class DagDocsGenerator {
  private readonly repoRoot: string

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot
  }

  async generate(): Promise<DagDocsOutput> {
    const packages = await this.loadPackages()
    const ordered = this.topologicalSort(packages)
    return {
      diagramMmd: this.renderMermaid(ordered),
      packagesMd: this.renderMarkdown(ordered),
    }
  }

  private async loadPackages(): Promise<PackageNode[]> {
    const packagesDir = path.join(this.repoRoot, "packages")
    const entries = await readdir(packagesDir, { withFileTypes: true })
    const dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right))

    const rawPackages: Array<{ dir: string; json: PackageJson }> = []
    for (const dir of dirs) {
      const pkgPath = path.join(packagesDir, dir, "package.json")
      const content = await readFile(pkgPath, "utf8")
      const json = JSON.parse(content) as PackageJson
      rawPackages.push({ dir, json })
    }

    const internalNames = new Set(rawPackages.map((item) => item.json.name))
    return rawPackages.map(({ dir, json }) => {
      const allDeps = Object.keys(json.dependencies ?? {})
      const internalDeps = allDeps
        .filter((dep) => internalNames.has(dep))
        .sort((left, right) => left.localeCompare(right))
      const externalDeps = allDeps
        .filter((dep) => !internalNames.has(dep))
        .sort((left, right) => left.localeCompare(right))
      return {
        dir,
        name: json.name,
        version: json.version,
        description: json.description ?? PACKAGE_DESCRIPTIONS[json.name] ?? "",
        internalDeps,
        externalDeps,
        isBin: json.bin !== undefined,
      }
    })
  }

  private topologicalSort(nodes: PackageNode[]): PackageNode[] {
    const byName = new Map(nodes.map((node) => [node.name, node]))
    const visited = new Set<string>()
    const visiting = new Set<string>()
    const ordered: PackageNode[] = []

    const visit = (node: PackageNode): void => {
      if (visited.has(node.name)) return
      if (visiting.has(node.name)) {
        throw new Error(`Circular internal dependency detected involving ${node.name}`)
      }
      visiting.add(node.name)
      for (const dep of node.internalDeps) {
        const target = byName.get(dep)
        if (target !== undefined) visit(target)
      }
      visiting.delete(node.name)
      visited.add(node.name)
      ordered.push(node)
    }

    const sortedNodes = [...nodes].sort((left, right) => left.name.localeCompare(right.name))
    for (const node of sortedNodes) {
      visit(node)
    }
    return ordered
  }

  private nodeId(name: string): string {
    return name.replace(/^@ttt\//, "").replaceAll("-", "_")
  }

  private renderMermaid(nodes: PackageNode[]): string {
    const lines: string[] = [
      "flowchart BT",
    ]
    for (const node of nodes) {
      const label = node.isBin ? `${node.name} (bin)` : node.name
      lines.push(`  ${this.nodeId(node.name)}["${label}"]`)
    }
    lines.push("")
    for (const node of nodes) {
      for (const dep of node.internalDeps) {
        lines.push(`  ${this.nodeId(node.name)} --> ${this.nodeId(dep)}`)
      }
    }
    return `${lines.join("\n")}\n`
  }

  private renderMarkdown(nodes: PackageNode[]): string {
    const diagram = this.renderMermaid(nodes).trimEnd()
    const rows = nodes.map((node) => {
      const internal = node.internalDeps.length === 0
        ? "none"
        : node.internalDeps.map((dep) => `\`${dep}\``).join(", ")
      const external = node.externalDeps.length === 0
        ? "none"
        : node.externalDeps.map((dep) => `\`${dep}\``).join(", ")
      const role = node.description || PACKAGE_DESCRIPTIONS[node.name] || ""
      return `| \`${node.name}\` | \`packages/${node.dir}\` | ${internal} | ${external} | ${role} |`
    })

    return [
      "---",
      "title: Packages",
      "description: Generated inventory and dependency graph of all ttt workspace packages.",
      "---",
      "",
      "# Packages",
      "",
      "> Generated by `pnpm run docs:gen` from `packages/*/package.json`. Do not edit by hand.",
      "",
      `${nodes.length} workspace packages form a strict acyclic dependency graph. Arrows point from dependent to dependency; nothing imports upward.`,
      "",
      "```mermaid",
      diagram,
      "```",
      "",
      "## Inventory",
      "",
      "| Package | Directory | Internal deps | Runtime deps | Responsibility |",
      "| --- | --- | --- | --- | --- |",
      ...rows,
      "",
      "## See also",
      "",
      "- [Architecture overview](../architecture/index.md)",
      "- [Public API reference](./api/index.md)",
      "",
    ].join("\n")
  }
}

import { createRequire } from "node:module"
import path from "node:path"

interface JsonSchemaObject {
  type?: string | string[]
  enum?: unknown[]
  const?: unknown
  default?: unknown
  minimum?: number
  maximum?: number
  minLength?: number
  minProperties?: number
  pattern?: string
  deprecated?: boolean
  description?: string
  required?: string[]
  additionalProperties?: boolean | JsonSchemaObject
  properties?: Record<string, JsonSchemaObject>
  if?: JsonSchemaObject
  then?: JsonSchemaObject
  anyOf?: JsonSchemaObject[]
}

interface ZodLike {
  object(shape: Record<string, unknown>): ZodTypeLike
  strictObject(shape: Record<string, unknown>): ZodTypeLike
  record(key: unknown, value: unknown): ZodTypeLike
  string(): ZodStringLike
  number(): ZodNumberLike
  int(): ZodNumberLike
  boolean(): ZodTypeLike
  unknown(): ZodTypeLike
  literal(value: string | boolean): ZodTypeLike
  union(options: unknown[]): ZodTypeLike
  toJSONSchema(schema: unknown, options?: { target?: string }): Record<string, unknown>
}

interface ZodTypeLike {
  optional(): ZodTypeLike
  default(value: unknown): ZodTypeLike
  meta(data: Record<string, unknown>): ZodTypeLike
}

interface ZodStringLike extends ZodTypeLike {
  min(length: number): ZodStringLike
  regex(pattern: RegExp): ZodStringLike
}

interface ZodNumberLike extends ZodTypeLike {
  min(value: number): ZodNumberLike
  max(value: number): ZodNumberLike
}

export interface ConfigDocsOutput {
  schemaJson: string
  configMd: string
}

const SCHEMA_ID = "https://raw.githubusercontent.com/tasarren/ttt/main/config.schema.json"
const MAX_TIMER_MS = 2 ** 31 - 1
const MAX_SECONDS = Math.floor(MAX_TIMER_MS / 1000)

/**
 * Builds the canonical `~/.ttt/config.jsonc` JSON Schema via Zod v4 `z.toJSONSchema()`
 * and renders `docs/reference/config.md`.
 */
export class ConfigDocsGenerator {
  private readonly repoRoot: string

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot
  }

  generate(): ConfigDocsOutput {
    const daemonRequire = createRequire(path.join(this.repoRoot, "packages/daemon/package.json"))
    const zodModule = daemonRequire("zod") as { z: ZodLike }
    const z = zodModule.z

    const retiredNote = "Retired and ignored: normal mail wakes at turn end after a fixed quiet window."
    const rootSchema = z.strictObject({
      $schema: z.string().optional().meta({
        description: "Schema location for editors; ttt ignores it.",
      }),
      notifySeconds: z.int().min(0).optional().meta({
        deprecated: true,
        description: retiredNote,
      }),
      notifyOverrides: z.record(z.string(), z.unknown()).optional().meta({
        deprecated: true,
        description: retiredNote,
      }),
      notifyCooldownSeconds: z.int().min(0).optional().meta({
        deprecated: true,
        description: retiredNote,
      }),
      notifyCooldownOverrides: z.record(z.string(), z.unknown()).optional().meta({
        deprecated: true,
        description: retiredNote,
      }),
      readMax: z.int().min(1).max(1000).optional().meta({
        default: 10,
        description: "Default --max for ttt read and ttt threads.",
      }),
      staleMinutes: z.int().min(0).max(MAX_SECONDS).optional().meta({
        default: 15,
        description: "ttt threads marks a thread stale after this many minutes without a message; 0 disables.",
      }),
      capture: z.strictObject({
        lines: z.int().min(1).optional().meta({
          default: 40,
          description: "Default --lines for ttt tmux capture.",
        }),
        maxLines: z.int().min(1).optional().meta({
          default: 500,
          description: "Upper bound for --lines.",
        }),
      }).optional(),
      wait: z.strictObject({
        seconds: z.int().min(1).max(MAX_SECONDS).optional().meta({
          default: 120,
          description: "Default --timeout for --wait.",
        }),
        maxSeconds: z.int().min(1).max(MAX_SECONDS).optional().meta({
          default: 300,
          description: "Upper bound for --timeout.",
        }),
        maxIdle: z.int().min(1).optional().meta({
          default: 5,
          description: "Consecutive empty read --waits before the next one exits idle instead of waiting.",
        }),
      }).optional(),
      tmux: z.strictObject({
        enabled: z.union([z.boolean(), z.literal("auto")]).optional().meta({
          default: "auto",
          description: "auto detects tmux on PATH; false refuses tmux-backed command contexts before any terminal effect.",
        }),
        inputSettleMs: z.int().min(0).max(MAX_TIMER_MS).optional().meta({
          default: 800,
          description: "Pause after clearing the target's input line.",
        }),
        postPasteMs: z.int().min(0).max(MAX_TIMER_MS).optional().meta({
          default: 500,
          description: "Pause after the paste and between Enter presses.",
        }),
        enterPresses: z.int().min(0).optional().meta({
          default: 3,
          description: "Enter presses after a paste; slow TUIs swallow the first.",
        }),
        postSendMs: z.int().min(0).max(MAX_TIMER_MS).optional().meta({
          default: 300,
          description: "Pause after the last Enter.",
        }),
        badges: z.boolean().optional().meta({
          default: true,
          description: "Mirror unread counts into the @ttt_unread window option after each command.",
        }),
      }).optional(),
      wake: z.strictObject({
        enabled: z.boolean().optional().meta({
          default: true,
          description: "false disables native wake and sender warnings; pane delivery and prompt hooks stay.",
        }),
        warnSeconds: z.int().min(10).max(86_400).optional().meta({
          default: 300,
          description: "Minimum age of an unread message with no accepted wake or paste before the sender is warned.",
        }),
      }).optional(),
      remote: z.strictObject({
        enabled: z.boolean().optional().meta({
          default: false,
          description: "true enables the remote WebSocket listener (requires remote.token).",
        }),
        host: z.string().regex(/\S/).optional().meta({
          default: "127.0.0.1",
          description: "Bind address for the remote WebSocket listener.",
        }),
        port: z.int().min(0).max(65_535).optional().meta({
          default: 0,
          description: "Port for the remote WebSocket listener; 0 picks a free port.",
        }),
        token: z.string().regex(/\S/).optional().meta({
          description: "Required Bearer token when remote.enabled is true.",
        }),
        tls: z.strictObject({
          cert: z.string().min(1).meta({
            description: "Path to PEM TLS certificate.",
          }),
          key: z.string().min(1).meta({
            description: "Path to PEM TLS private key.",
          }),
        }).optional().meta({
          description: "Native TLS for the listener; both paths are required.",
        }),
      }).optional().meta({
        description: "Optional remote WebSocket transport (disabled by default).",
      }),
      harnesses: z.record(
        z.string(),
        z.strictObject({
          bin: z.string().min(1).optional().meta({
            description: "Launch command; default the preset's command, required without a preset.",
          }),
          ready: z.string().min(1).optional().meta({
            description: "Regular expression for the ready screen; default the preset's, required without a preset.",
          }),
          limited: z.string().min(1).optional().meta({
            description: "Placeholder regular expression for an out-of-tokens screen line; matched nowhere yet.",
          }),
          default: z.boolean().optional().meta({
            description: "The harness a bare --harness means; exactly one entry is true.",
          }),
        }),
      ).optional().meta({
        description: "Harnesses ttt tmux create --harness may start. Absent: every shipped preset, no default. Present: only declared names; exactly one default.",
      }),
    })

    const generated = z.toJSONSchema(rootSchema, { target: "draft-2020-12" }) as JsonSchemaObject
    const remoteProps = generated.properties?.["remote"]
    if (remoteProps !== undefined) {
      remoteProps.if = { properties: { enabled: { const: true } }, required: ["enabled"] }
      remoteProps.then = { required: ["token"] }
    }
    const harnessesProps = generated.properties?.["harnesses"]
    if (harnessesProps !== undefined) {
      harnessesProps.minProperties = 1
    }

    const normalized: Record<string, unknown> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: SCHEMA_ID,
      title: "ttt config (~/.ttt/config.jsonc)",
      type: "object",
      additionalProperties: false,
      properties: generated.properties ?? {},
    }

    return {
      schemaJson: `${JSON.stringify(normalized, null, 2)}\n`,
      configMd: this.renderMarkdown(generated),
    }
  }

  private renderMarkdown(schema: JsonSchemaObject): string {
    const rows: string[] = []
    this.collectRows(schema.properties ?? {}, "", rows)

    const lines: string[] = [
      "---",
      "title: Configuration",
      "description: Generated reference for ~/.ttt/config.jsonc and config.schema.json.",
      "---",
      "",
      "# Configuration",
      "",
      "> Generated by `pnpm run docs:gen` via Zod v4 `z.toJSONSchema()`. Do not edit by hand.",
      "",
      "`ttt` reads `~/.ttt/config.jsonc` (preferred) or `~/.ttt/config.json`. Editors can attach [`config.schema.json`](../../config.schema.json) via the top-level `$schema` key.",
      "",
      "## Settings",
      "",
      "| Key | Type | Default | Constraints | Description |",
      "| --- | --- | --- | --- | --- |",
      ...rows,
      "",
      "## Notes",
      "",
      "- When `remote.enabled` is `true`, `remote.token` is required.",
      "- When `harnesses` is present, at least one entry is required and exactly one entry must set `default: true`.",
      "- Deprecated keys (`notifySeconds`, `notifyOverrides`, `notifyCooldownSeconds`, `notifyCooldownOverrides`) are accepted and ignored.",
      "",
    ]

    return lines.join("\n")
  }

  private collectRows(properties: Record<string, JsonSchemaObject>, prefix: string, rows: string[]): void {
    const keys = Object.keys(properties)
    for (const key of keys) {
      const prop = properties[key]
      if (prop === undefined) continue
      const fullKey = prefix === "" ? key : `${prefix}.${key}`
      const typeText = this.formatType(prop)
      const defaultText = prop.default === undefined ? "—" : `\`${JSON.stringify(prop.default)}\``
      const constraints = this.formatConstraints(prop)
      const descPrefix = prop.deprecated === true ? "**Deprecated.** " : ""
      const desc = `${descPrefix}${prop.description ?? ""}`.replaceAll("|", "\\|").trim()
      rows.push(`| \`${fullKey}\` | \`${typeText}\` | ${defaultText} | ${constraints} | ${desc} |`)

      if (prop.properties !== undefined) {
        this.collectRows(prop.properties, fullKey, rows)
      } else if (typeof prop.additionalProperties === "object" && prop.additionalProperties.properties !== undefined) {
        this.collectRows(prop.additionalProperties.properties, `${fullKey}.<name>`, rows)
      }
    }
  }

  private formatType(prop: JsonSchemaObject): string {
    if (prop.enum !== undefined) {
      return prop.enum.map((value) => JSON.stringify(value)).join(" | ")
    }
    if (prop.anyOf !== undefined) {
      return prop.anyOf
        .map((branch) => {
          if (branch.const !== undefined) return JSON.stringify(branch.const)
          return this.formatType(branch)
        })
        .join(" | ")
    }
    if (Array.isArray(prop.type)) return prop.type.join(" | ")
    return prop.type ?? "unknown"
  }

  private formatConstraints(prop: JsonSchemaObject): string {
    const parts: string[] = []
    if (prop.minimum !== undefined) parts.push(`min ${prop.minimum}`)
    if (prop.maximum !== undefined) parts.push(`max ${prop.maximum}`)
    if (prop.minLength !== undefined) parts.push(`minLength ${prop.minLength}`)
    if (prop.minProperties !== undefined) parts.push(`minProperties ${prop.minProperties}`)
    if (prop.pattern !== undefined) parts.push(`pattern \`${prop.pattern.replaceAll("|", "\\|")}\``)
    return parts.length === 0 ? "—" : parts.join(", ")
  }
}

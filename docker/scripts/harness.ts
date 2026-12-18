// What the lab knows about each harness: its TUI command, ready line, chat variable, sign-in file, native keys
// and the configs `ttt setup` edits. Pure facts; no environment reads.
import { homedir } from "node:os"
import { join } from "node:path"

export const HARNESS = { claude: "claude", codex: "codex", opencode: "opencode", antigravity: "antigravity" } as const
export type Harness = (typeof HARNESS)[keyof typeof HARNESS]
export const HARNESSES: readonly Harness[] = Object.values(HARNESS)

export const TARGET = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  opencodeStandalone: "opencode-standalone",
  antigravity: "antigravity",
} as const
export type Target = (typeof TARGET)[keyof typeof TARGET]
export const TARGETS: readonly Target[] = Object.values(TARGET)

/** The harness behind a target; two targets can run the same harness in different modes. */
export const HARNESS_OF: Readonly<Record<Target, Harness>> = {
  claude: HARNESS.claude,
  codex: HARNESS.codex,
  opencode: HARNESS.opencode,
  "opencode-standalone": HARNESS.opencode,
  antigravity: HARNESS.antigravity,
}

/** The target shared configs use for a harness. */
export const TARGET_OF: Readonly<Record<Harness, Target>> = {
  claude: TARGET.claude,
  codex: TARGET.codex,
  opencode: TARGET.opencode,
  antigravity: TARGET.antigravity,
}

/** Short tmux window and teammate name per target (unique when two targets share a harness). */
export const PANE_NAME: Readonly<Record<Target, string>> = {
  claude: "CL",
  codex: "CO",
  opencode: "OP",
  "opencode-standalone": "OS",
  antigravity: "AG",
}

const HOME = homedir()

/** The interactive TUI. Codex keeps real /hooks trust: no hook bypass flag. */
export const COMMAND: Readonly<Record<Target, readonly string[]>> = {
  claude: ["claude", "--dangerously-skip-permissions"],
  codex: ["codex", "--dangerously-bypass-approvals-and-sandbox"],
  // Server mode uses the default background service, the shared-service path real users have: the TUI
  // starts/reuses `opencode serve --service`, which registers ~/.local/state/opencode/service.json
  // (url/password), the registration `ttt join` reads for native wake.
  opencode: ["opencode", "--auto"],
  // Standalone: private server inside the TUI process; no background service and no service.json registration.
  "opencode-standalone": ["opencode", "--auto", "--standalone"],
  antigravity: ["agy", "--dangerously-skip-permissions"],
}

/** A screen line that means the TUI accepts input. */
export const READY: Readonly<Record<Harness, RegExp>> = {
  claude: /auto mode on|plan mode on|accept edits on|bypass permissions on/,
  codex: /Ask Codex to do anything/,
  opencode: /Ask anything/,
  antigravity: /\? for shortcuts/,
}

/** The variable the harness sets for its chat; ttt reads the chat from it. */
export const CHAT_VAR: Readonly<Record<Harness, string>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  opencode: "OPENCODE_SESSION_ID",
  antigravity: "ANTIGRAVITY_CONVERSATION_ID",
}

/** Stops the shared background process a TUI leaves behind (OpenCode service, Codex app-server daemon). */
export const STOP: Partial<Record<Target, readonly string[]>> = {
  opencode: ["opencode", "service", "stop"],
  codex: ["codex", "app-server", "daemon", "stop"],
}

/** Sign-in file: its Compose secret name (docker/secrets/) and where the harness reads it below HOME. */
export const OAUTH: Readonly<Record<Harness, { secret: string, home: string }>> = {
  claude: { secret: "claude-credentials.json", home: ".claude/.credentials.json" },
  codex: { secret: "codex-auth.json", home: ".codex/auth.json" },
  opencode: { secret: "opencode-auth.json", home: ".local/share/opencode/auth.json" },
  antigravity: { secret: "antigravity-oauth-token", home: ".gemini/antigravity-cli/antigravity-oauth-token" },
}

/** Native keys each harness reads itself. */
export const KEYS: Readonly<Record<Harness, readonly string[]>> = {
  claude: ["ANTHROPIC_API_KEY"],
  codex: ["OPENAI_API_KEY"],
  opencode: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"],
  antigravity: ["GEMINI_API_KEY"],
}

/** Text that marks the ttt entry in a config `ttt setup` edits. */
const ENTRY = { hook: "ttt hook", plugin: "opencode-plugin" } as const

export interface SetupTarget { path: string, entry: string }

/** Config file `ttt setup` edits, global or in project folder `root`. */
export function setupTarget(harness: Harness, root?: string): SetupTarget {
  switch (harness) {
    case HARNESS.claude: return { path: join(root ?? HOME, ".claude", "settings.json"), entry: ENTRY.hook }
    case HARNESS.codex: return { path: join(root ?? HOME, ".codex", "hooks.json"), entry: ENTRY.hook }
    case HARNESS.opencode:
      return { path: root ? join(root, "opencode.jsonc") : join(HOME, ".config", "opencode", "opencode.jsonc"), entry: ENTRY.plugin }
    case HARNESS.antigravity:
      return { path: root ? join(root, ".agents", "hooks.json") : join(HOME, ".gemini", "config", "hooks.json"), entry: ENTRY.hook }
  }
}

/** Adds an entry ttt does not own beside the ttt entry, in the shape `ttt setup` edits (the `--remove` keep proof). */
export function seed(harness: Harness, config: Record<string, unknown>, command: string): void {
  switch (harness) {
    case HARNESS.opencode:
      config["plugins"] = [...(config["plugins"] as unknown[] | undefined ?? []), { package: command }]
      return
    case HARNESS.antigravity:
      config["keep"] = { Stop: [{ type: "command", command }] }
      return
    case HARNESS.claude:
    case HARNESS.codex: {
      const hooks = (config["hooks"] ??= {}) as Record<string, unknown[]>
      hooks["UserPromptSubmit"] = [...hooks["UserPromptSubmit"] ?? [], { hooks: [{ type: "command", command }] }]
    }
  }
}

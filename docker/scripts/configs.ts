// Writes every harness config and the ttt settings into the container HOME, each for its harness's credential route.
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { route, ROUTE, signInFile, tui } from "./auth.ts"
import type { Route } from "./auth.ts"
import { HARNESS, HARNESSES, HARNESS_OF, OAUTH, READY, TARGET_OF } from "./harness.ts"
import type { Harness, Target } from "./harness.ts"
import { ENV, model, PROXY_URL, variable } from "./settings.ts"

const HOME = homedir()
const PRIVATE_FILE = 0o600
const PRIVATE_DIR = 0o700
/** The proxy as an OpenAI-compatible provider, for harnesses that cannot point their default provider at it. */
const PROXY_PROVIDER = "lab"
/** Claude stores its "use this API key?" answer by the key's last characters. */
const CLAUDE_KEY_SUFFIX = 20

function write(path: string, text: string): void {
  mkdirSync(dirname(join(HOME, path)), { recursive: true })
  writeFileSync(join(HOME, path), text, { mode: PRIVATE_FILE })
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
/** `{ [key]: value }` when value is set, else nothing to spread. */
const optional = <T>(key: string, value: T | ""): Record<string, T> => (value === "" ? {} : { [key]: value })

/** Sign-in files are copied, never linked: token refreshes stay in the container home. */
function signIn(harness: Harness): void {
  const target = join(HOME, OAUTH[harness].home)
  mkdirSync(dirname(target), { recursive: true, mode: PRIVATE_DIR })
  copyFileSync(signInFile(harness), target)
  chmodSync(target, PRIVATE_FILE)
}

function claude(using: Route, chat: string): void {
  const key = variable("ANTHROPIC_API_KEY")
  write(".claude.json", json({
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    ...(using === ROUTE.key ? { customApiKeyResponses: { approved: [key.slice(-CLAUDE_KEY_SUFFIX)], rejected: [] } } : {}),
    projects: { [chat]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 1 } },
  }))
  write(".claude/settings.json", json({ env: { ENABLE_TOOL_SEARCH: "0" }, ...optional("model", model(HARNESS.claude)) }))
}

function codex(using: Route, chat: string): void {
  // Codex reads a native key from its auth file (what `codex login --with-api-key` writes), not from the environment.
  if (using === ROUTE.key) write(".codex/auth.json", json({ auth_mode: "apikey", OPENAI_API_KEY: variable("OPENAI_API_KEY") }))
  const name = model(HARNESS.codex)
  // Codex ignores OPENAI_BASE_URL for its default provider, so the proxy becomes its own provider.
  write(".codex/config.toml", [
    "check_for_update_on_startup = false",
    ...(name ? [`model = ${JSON.stringify(name)}`] : []),
    ...(using === ROUTE.proxy ? [
      `model_provider = "${PROXY_PROVIDER}"`,
      `[model_providers.${PROXY_PROVIDER}]`,
      `name = "${PROXY_PROVIDER}"`,
      `base_url = ${JSON.stringify(`${PROXY_URL}/v1`)}`,
      `env_key = "${ENV.proxyKey}"`,
      "wire_api = \"responses\"",
    ] : []),
    `[projects.${JSON.stringify(chat)}]`,
    "trust_level = \"trusted\"",
    "",
  ].join("\n"))
}

function opencode(using: Route): void {
  const name = model(HARNESS.opencode)
  const proxied = using === ROUTE.proxy
  // The key stays in the environment, never in the file; the proxy route allows the proxy provider only.
  write(".config/opencode/opencode.jsonc", json({
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    autoupdate: false,
    ...(proxied ? {
      enabled_providers: [PROXY_PROVIDER],
      providers: { [PROXY_PROVIDER]: {
        env: [ENV.proxyKey],
        package: "@opencode-ai/ai/providers/openai-compatible",
        settings: { baseURL: `${PROXY_URL}/v1`, apiKey: `{env:${ENV.proxyKey}}` },
        models: name ? { [name]: { name } } : {},
      } },
    } : {}),
    ...optional("model", name && proxied ? `${PROXY_PROVIDER}/${name}` : name),
  }))
}

function antigravity(using: Route, chat: string): void {
  // `ttt setup` writes global hooks only where the harness config folder exists.
  mkdirSync(join(HOME, ".gemini", "config"), { recursive: true })
  write(".gemini/antigravity-cli/settings.json", json({
    ...(using === ROUTE.key ? { modelProvider: "gemini" } : {}),
    onboardingComplete: true,
    telemetryEnabled: false,
    showTips: false,
    showFeedbackSurvey: false,
    trustedWorkspaces: [chat],
    ...optional("model", model(HARNESS.antigravity)),
  }))
}

/** Writes every harness and ttt config into HOME for each harness's route; trusts folder `chat`. */
export function configure(chat: string): void {
  for (const harness of HARNESSES) {
    const using = route(harness)
    if (using === ROUTE.oauth) signIn(harness)
    switch (harness) {
      case HARNESS.claude: claude(using, chat); break
      case HARNESS.codex: codex(using, chat); break
      case HARNESS.opencode: opencode(using); break
      case HARNESS.antigravity: antigravity(using, chat); break
    }
  }
  tttConfig(false)
}

/**
 * ttt settings with native wake on or off (the daemon reads them at restart). `ttt tmux create` starts the
 * same TUIs; `target` selects the mode when a harness has more than one lab target.
 */
export function tttConfig(wake: boolean, target?: Target): void {
  write(".ttt/config.jsonc", json({
    staleMinutes: 15,
    wake: { enabled: wake },
    tmux: { enabled: true, inputSettleMs: 50, postPasteMs: 50, enterPresses: 1, postSendMs: 50 },
    harnesses: Object.fromEntries(HARNESSES.map((harness) => {
      const selected = target !== undefined && HARNESS_OF[target] === harness ? target : TARGET_OF[harness]
      return [harness, {
        bin: tui(selected),
        ready: READY[harness].source,
        ...(harness === HARNESS.claude ? { default: true } : {}),
      }]
    })),
  }))
}

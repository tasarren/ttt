export {
  ENTRY_KEYS,
  HARNESS_PRESETS,
  Harness,
  compileSerializedPattern,
  harnessPreset,
  hydrateHarnessSettings,
  parseHarnesses,
  parseHarnessesJson,
  shippedHarnesses,
  shippedHarnessesJson,
} from "./presets.ts"
export type { HarnessPreset, SerializedHarnessSettings } from "./presets.ts"

export {
  END_HOOK_TIMEOUT_SECONDS,
  HOOK_TIMEOUT_SECONDS,
  TITLE_TIMEOUT_MS,
  WAKE_TIMEOUT_MS,
  WakeOutcome,
  chatTitle,
} from "./adapter.ts"
export type {
  HarnessAdapter,
  HarnessSetupTarget,
  HookEntry,
  SetupFileTarget,
  TitleRequest,
  WakeRequest,
} from "./adapter.ts"

export { AntigravityHarness, createAntigravitySeatProbe, saveAntigravityRoute } from "./antigravity/index.ts"
export { ClaudeHarness, claudeTitleMarker } from "./claude/index.ts"
export { CodexHarness } from "./codex/index.ts"
export { codexControl, codexSocket, wsFrame, wsFrames } from "./codex/codex-control.ts"
export { OpenCodeHarness, opencodeFetch } from "./opencode/index.ts"
export { HookRunner } from "./hook.ts"
export { HarnessRegistry, createHarnessesModule, harnessesModule } from "./registry.ts"
export type { HarnessesModuleOptions } from "./registry.ts"
export { HarnessSetup, defaultSetupPaths, setupCommand } from "./setup.ts"
export type { SetupPathResolver } from "./setup.ts"

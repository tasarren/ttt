export {
  ENTRY_KEYS,
  HARNESS_PRESETS,
  Harness,
  harnessPreset,
  parseHarnesses,
  shippedHarnesses,
} from "./presets.ts"
export type { HarnessPreset } from "./presets.ts"

export { claudeWake } from "./claude-wake.ts"
export {
  WAKE_TIMEOUT_MS,
  codexControl,
  codexSocket,
  opencodeFetch,
  wakeChat,
  wsFrame,
  wsFrames,
} from "./wake.ts"
export type { WakeOutcome } from "./wake.ts"

export { createAntigravitySeatProbe, saveAntigravityRoute } from "./antigravity.ts"
export { chatTitle, claudeTitleMarker, titleChat } from "./chat-title.ts"
export { createSetupCommand, defaultSetupPaths, setup, setupCommand } from "./setup.ts"
export { createHarnessesModule, createWakeDeliveryHandler, harnessesModule } from "./module.ts"
export type { HarnessesModuleOptions } from "./module.ts"

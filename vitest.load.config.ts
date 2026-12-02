import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// Same as vitest.config.ts: host harness chats never leak into tests, and pane shells write no history.
delete process.env["CLAUDE_CODE_SESSION_ID"]
delete process.env["CODEX_THREAD_ID"]
delete process.env["OPENCODE_SESSION_ID"]
delete process.env["ANTIGRAVITY_CONVERSATION_ID"]
delete process.env["ANTIGRAVITY_LS_ADDRESS"]
delete process.env["ANTIGRAVITY_CSRF_TOKEN"]
delete process.env["TTT_CHAT"]
process.env["HISTFILE"] = "/dev/null"
process.env["HISTSIZE"] = "0"
// Scratch homes, daemon and tmux sockets land under the repository's ignored .orchestrator/tmp/run, never /tmp:
// every mkdtemp(tmpdir()) in tests and their children follows TMPDIR. Keep it short: Unix socket paths
// (Codex control sockets under a home) must stay below about 107 bytes.
const scratch = fileURLToPath(new URL(".orchestrator/tmp/run", import.meta.url))
mkdirSync(scratch, { recursive: true })
process.env["TMPDIR"] = scratch
process.env["TMUX_TMPDIR"] = scratch // tmux ignores TMPDIR; private -L sockets go here too
process.env["GIT_CEILING_DIRECTORIES"] = scratch // scratch repos and folders never see this checkout as their git root

// ACC-35 workload (TASK-34): minutes of seeding and load, so it runs only through `pnpm run check:load`.
export default defineConfig({ test: { include: ["packages/cli/tests/load.test.ts"], pool: "forks", testTimeout: 600_000, hookTimeout: 60_000 } })

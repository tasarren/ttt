import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// The host harness chat must not become the caller of every spawned test CLI (DEC-144).
delete process.env["CLAUDE_CODE_SESSION_ID"]
delete process.env["CODEX_THREAD_ID"]
delete process.env["OPENCODE_SESSION_ID"]
delete process.env["ANTIGRAVITY_CONVERSATION_ID"]
delete process.env["ANTIGRAVITY_LS_ADDRESS"]
delete process.env["ANTIGRAVITY_CSRF_TOKEN"]
delete process.env["TTT_CHAT"]
// Test panes run no shell (dd reads and drops input); this is the second layer: if a pane or lab script ever
// starts bash, it writes no history to the owner's ~/.bash_history.
process.env["HISTFILE"] = "/dev/null"
process.env["HISTSIZE"] = "0"
// Daemons started by tests wake reply-needed mail after 1 s quiet (6 s at most) instead of 10 s / 60 s.
process.env["TTT_TEST_QUIET_MS"] = "1000"
// Scratch homes, daemon and tmux sockets land under the repository's ignored tmp/, never /tmp:
// every mkdtemp(tmpdir()) in tests and their children follows TMPDIR. Keep it short: Unix socket paths
// (Codex control sockets under a home) must stay below about 107 bytes.
const scratch = fileURLToPath(new URL("tmp", import.meta.url))
mkdirSync(scratch, { recursive: true })
process.env["TMPDIR"] = scratch
process.env["TMUX_TMPDIR"] = scratch // tmux ignores TMPDIR; private -L sockets go here too
process.env["GIT_CEILING_DIRECTORIES"] = scratch // scratch repos and folders never see this checkout as their git root

export default defineConfig({
  test: {
    include: ["packages/*/tests/*.test.{ts,mjs}"],
    exclude: ["**/node_modules/**", "packages/cli/tests/load.test.ts"],
    // Real tmux servers, daemons and SQLite files: forked workers keep process state isolated per file.
    pool: "forks",
    ...(process.env["CI"] ? { maxWorkers: 2 } : {}),
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})

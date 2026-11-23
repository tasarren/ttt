import { defineConfig } from "vitest/config"

// The host harness chat must not become the caller of every spawned test CLI (DEC-144).
delete process.env["CLAUDE_CODE_SESSION_ID"]
delete process.env["CODEX_THREAD_ID"]
delete process.env["OPENCODE_SESSION_ID"]
delete process.env["TTT_CHAT"]

export default defineConfig({
  test: {
    include: ["packages/*/tests/*.test.{ts,mjs}"],
    exclude: ["**/node_modules/**", "packages/cli/tests/load.test.ts"],
    // Real tmux servers, daemons and SQLite files: forked workers keep process state isolated per file.
    pool: "forks",
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})

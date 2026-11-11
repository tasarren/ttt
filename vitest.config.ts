import { defineConfig } from "vitest/config"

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

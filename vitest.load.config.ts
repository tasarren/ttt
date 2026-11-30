import { defineConfig } from "vitest/config"

// Same as vitest.config.ts: pane shells never write the owner's shell history.
process.env["HISTFILE"] = "/dev/null"
process.env["HISTSIZE"] = "0"

// ACC-35 workload (TASK-34): minutes of seeding and load, so it runs only through `pnpm run check:load`.
export default defineConfig({ test: { include: ["packages/cli/tests/load.test.ts"], pool: "forks", testTimeout: 600_000, hookTimeout: 60_000 } })

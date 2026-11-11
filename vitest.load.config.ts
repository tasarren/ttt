import { defineConfig } from "vitest/config"

// ACC-35 workload (TASK-34): minutes of seeding and load, so it runs only through `pnpm run check:load`.
export default defineConfig({ test: { include: ["packages/cli/tests/load.test.ts"], pool: "forks", testTimeout: 600_000, hookTimeout: 60_000 } })

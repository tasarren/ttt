import { defineConfig } from "tsdown"

// Internal store entry and the daemon worker share the package-relative ../migrations/ lookup.
// The worker is a separate build so it does not split database.mjs into another chunk name.
// Subpath exports (./client, ./events, ./core) stay lightweight: client never bundles sqlite/drizzle/tmux.
export default defineConfig([
  {
    entry: { ttt: "packages/cli/src/ttt.ts", database: "packages/engine/src/database.ts" },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: ["dist", "migrations"],
    dts: false,
    outputOptions: { chunkFileNames: "[name].mjs" },
    deps: { alwaysBundle: [/^@ttt\//, /^drizzle-orm(?:\/|$)/, "jsonc-parser", "ws", "commander"], onlyBundle: false },
    // jsonc-parser ships a UMD `main` whose inner requires cannot be inlined; its `module` build can.
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
    copy: { from: "packages/engine/migrations", to: "." },
  },
  {
    entry: { "daemon-worker": "packages/daemon/src/worker.ts" },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: false,
    dts: false,
    deps: { alwaysBundle: [/^@ttt\//, /^drizzle-orm(?:\/|$)/, "jsonc-parser"], onlyBundle: false },
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
  },
  {
    entry: {
      client: "packages/daemon-client/src/index.ts",
      events: "packages/events/src/index.ts",
      core: "packages/core/src/index.ts",
    },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: false,
    dts: true,
    outputOptions: { chunkFileNames: "[name].mjs" },
    // ponytail: Commander (CommonJS, never tree-shaken) rides the shared core chunk that `./client` also loads,
    // like zod. Move core's command builders to their own entry when a `@ttt/core` subpath export is allowed.
    deps: { alwaysBundle: [/^@ttt\//, "ws", "commander"], onlyBundle: false },
  },
])

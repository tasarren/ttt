import { defineConfig } from "tsdown"

// Internal store entry and the daemon worker share the package-relative ../migrations/ lookup.
// The worker is a separate build so it does not split database.mjs into another chunk name.
export default defineConfig([
  {
    entry: { ttt: "src/ttt.ts", database: "../board/src/database.ts" },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: ["dist", "migrations"],
    dts: false,
    outputOptions: { chunkFileNames: "[name].mjs" },
    deps: { alwaysBundle: [/^@ttt\//, /^drizzle-orm(?:\/|$)/, "jsonc-parser"], onlyBundle: false },
    // jsonc-parser ships a UMD `main` whose inner requires cannot be inlined; its `module` build can.
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
    copy: { from: "../board/migrations", to: "." },
  },
  {
    entry: { "daemon-worker": "src/daemon/worker.ts" },
    format: "esm",
    platform: "node",
    target: "node26",
    outDir: "dist",
    clean: false,
    dts: false,
    deps: { alwaysBundle: [/^@ttt\//, /^drizzle-orm(?:\/|$)/, "jsonc-parser"], onlyBundle: false },
    inputOptions: { resolve: { mainFields: ["module", "main"] } },
  },
])

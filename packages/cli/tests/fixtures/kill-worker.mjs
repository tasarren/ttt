// Test-only preload: track the candidate's worker threads and terminate one role on SIGUSR2.
// Proves the worker-failure boundary through the supported Node module surface, with no product seam.
import { createRequire, syncBuiltinESMExports } from "node:module"

const require = createRequire(import.meta.url)
const threads = require("node:worker_threads")
const Original = threads.Worker
const workers = []
if (process.env["TTT_PATCH_WORKER"] === "1") {
  threads.Worker = class extends Original {
    constructor(...args) {
      super(...args)
      workers.push({ worker: this, role: args[1]?.workerData?.role })
    }
  }
  syncBuiltinESMExports()
}

process.on("SIGUSR2", () => {
  const wanted = process.env["TTT_KILL_ROLE"]
  for (const entry of workers) if (wanted === undefined || entry.role === wanted) void entry.worker.terminate()
})

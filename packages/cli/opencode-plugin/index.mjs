// OpenCode v2 plugin: add the ttt notice to each model request, without a tool call.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export default {
  id: "ttt",
  setup: async (context) => {
    await context.session.hook("context", async (event) => {
      try {
        const { stdout } = await run("ttt", ["hook", "opencode", String(event.sessionID)], { timeout: 20_000 })
        const text = stdout.trimEnd()
        if (text !== "") event.system.push({ type: "text", text })
      } catch {
        // ttt hook exits 0 and reports failures on stderr; a missing binary must not block the prompt.
      }
    })
  },
}

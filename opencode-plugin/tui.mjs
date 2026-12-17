// OpenCode v2 TUI plugin: runs in each pane's TUI process, so it knows which session this pane shows. It reports
// the shown chat to ttt (`ttt hook opencode --start ID TITLE`) on start, on every session switch and on a rename, and
// `--end ID` when the TUI unloads. ttt rejoins a resumed chat and labels the pane; this file never touches tmux.
import { execFile } from "node:child_process"

const report = (args) => new Promise((done) => {
  execFile("ttt", ["hook", "opencode", ...args], { timeout: 20_000 }, () => done())
})

export default {
  id: "ttt-tui",
  setup: async (ctx) => {
    const { createEffect, createRoot } = await import("solid-js")
    let shown = ""
    let title = ""
    const show = (sessionID) => {
      const next = ctx.data.session.get(sessionID)?.title ?? ""
      if (sessionID === shown && next === title) return
      shown = sessionID
      title = next
      void report(["--start", sessionID, ...next === "" ? [] : [next]])
    }
    const dispose = createRoot((stop) => {
      createEffect(() => {
        const route = ctx.ui.router.current()
        if (route.type === "session") show(route.sessionID)
        else if (shown !== "") {
          // Home or a plugin page: this pane shows no chat now.
          void report(["--end", shown])
          shown = ""
          title = ""
        }
      })
      return stop
    })
    const off = ctx.data.on("session.renamed", (event) => {
      if (event.data?.sessionID === shown) show(shown)
    })
    // OpenCode may run setup twice at start; each generation cleans up its own effect and report.
    return async () => {
      off()
      dispose()
      if (shown !== "") await report(["--end", shown])
    }
  },
}

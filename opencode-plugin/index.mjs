// OpenCode v2 plugin: add the ttt notice to each model request, without a tool call.
// The first line (`ttt: joined as SESSION:NAME`; nothing for a chat outside ttt) never changes between requests and goes into
// the system prompt; mail lines (only while urgent mail is unread: normal mail arrives in full with the turn-end wake)
// go at the tail of the messages. Text that changes inside the system prompt would make the provider resend the whole
// conversation uncached.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export default {
  id: "ttt",
  setup: async (context) => {
    await context.session.hook("context", async (event) => {
      let stdout = ""
      try {
        ({ stdout } = await run("ttt", ["hook", "opencode", String(event.sessionID)], { timeout: 20_000 }))
      } catch {
        // ttt hook exits 0 and reports failures on stderr; a missing binary must not block the prompt.
        return
      }
      const [head = "", ...rest] = stdout.trimEnd().split("\n")
      if (head !== "") event.system.push({ type: "text", text: head })
      const mail = rest.join("\n")
      if (mail === "") return
      const part = { type: "text", text: mail }
      // A trailing user message takes the notice as one more part; after an assistant or tool message, a new user
      // message carries it, so no text is ever added to an assistant turn.
      const last = event.messages.at(-1)
      if (last?.role === "user") event.messages[event.messages.length - 1] = { ...last, content: [...last.content, part] }
      else event.messages.push({ id: "msg_ttt_notice", role: "user", content: [part] })
    })
  },
}

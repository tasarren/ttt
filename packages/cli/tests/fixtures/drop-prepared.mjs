// Test-only preload for startup fault boundaries. NODE_OPTIONS carries it to the guardian and candidate.
if (process.env["TTT_TEST_FAIL_CANDIDATE"] === "1" && process.argv.includes("--ttt-candidate")) {
  throw new Error("injected candidate failure before prepared")
}
// Swallow the candidate's `prepared` message so the guardian's grant never arrives.
if (process.env["TTT_TEST_DROP_PREPARED"] === "1") {
  const send = process.send.bind(process)
  process.send = (message, ...rest) => {
    if (message !== null && typeof message === "object" && message.kind === "prepared") {
      const callback = rest.find((value) => typeof value === "function")
      if (typeof callback === "function") callback()
      return true
    }
    return send(message, ...rest)
  }
}

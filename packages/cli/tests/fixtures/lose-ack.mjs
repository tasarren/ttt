// Test-only preload for `ttt ack`: once the ack request is written, drop the daemon's answer and close the
// socket, so the ack commits but the CLI never learns its outcome.
import net from "node:net"

if (process.argv.includes("ack")) {
  const { write, emit } = net.Socket.prototype
  let armed = false
  net.Socket.prototype.write = function(chunk, ...rest) {
    if (typeof chunk === "string" && chunk.includes("\"op\":\"ack\"")) armed = true
    return write.call(this, chunk, ...rest)
  }
  net.Socket.prototype.emit = function(event, ...args) {
    if (armed && event === "data") {
      this.destroy(new Error("injected lost ack response"))
      return true
    }
    return emit.call(this, event, ...args)
  }
}

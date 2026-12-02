// Test-only preload: once a request with op TTT_TEST_LOSE_OP (default ack) is written, drop that socket's answer
// and close it, so the request may commit but the CLI never learns its outcome. Other sockets are untouched.
import net from "node:net"

const op = `"op":"${process.env["TTT_TEST_LOSE_OP"] ?? "ack"}"`
const { write, emit } = net.Socket.prototype
const armed = new WeakSet()
net.Socket.prototype.write = function(chunk, ...rest) {
  if (typeof chunk === "string" && chunk.includes(op)) armed.add(this)
  return write.call(this, chunk, ...rest)
}
net.Socket.prototype.emit = function(event, ...args) {
  if (armed.has(this) && event === "data") {
    this.destroy(new Error(`injected lost ${op} response`))
    return true
  }
  return emit.call(this, event, ...args)
}

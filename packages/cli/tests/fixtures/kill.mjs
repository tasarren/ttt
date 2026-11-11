// Preload for `ttt migrate` interruption: SIGKILL inside the import transaction or right after its commit.
import { DatabaseSync } from "node:sqlite"

const at = process.env.TTT_KILL_AT
const { prepare, close } = DatabaseSync.prototype
DatabaseSync.prototype.prepare = function(statement) {
  if (at === "import" && statement.startsWith("insert into \"messages\"")) process.kill(process.pid, "SIGKILL")
  return prepare.call(this, statement)
}
DatabaseSync.prototype.close = function() {
  const store = this.isOpen && this.location()?.endsWith("ttt.sqlite")
  close.call(this)
  if (at === "commit" && store) process.kill(process.pid, "SIGKILL")
}

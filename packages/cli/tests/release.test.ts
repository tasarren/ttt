import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, readFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "vitest"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const root = fileURLToPath(new URL("../../../", import.meta.url))

test("the shipped inventory has no retired web, UI, notifier or prune runtime", async() => {
  for (const path of ["packages/cli/src/web.ts", "packages/cli/src/commands/notify.ts", "packages/cli/src/commands/prune.ts", "packages/webapp", "packages/ui-lib"]) {
    await assert.rejects(access(join(root, path)), (error: { code?: string }) => error.code === "ENOENT", path)
  }
  const pkg = JSON.parse(await readFile(join(root, "packages/cli/package.json"), "utf8")) as { bin: Record<string, string> }
  assert.deepEqual(Object.keys(pkg.bin), ["ttt"], "one public executable")
  const help = (await promisify(execFile)(process.execPath, [join(root, "packages/cli/src/ttt.ts"), "--help"])).stdout
  for (const retired of ["_notify", "ttt prune", "ttt web"]) assert.ok(!help.includes(retired), retired)
})

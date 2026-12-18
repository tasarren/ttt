// Test-only child: commit a stream of sends until the test SIGKILLs it, proving commit atomicity.
import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { MailboxScheduler } from "@ttt/board"
import { EngineStore } from "@ttt/engine"

const home = process.argv[2]
const db = new EngineStore(join(home, "ttt.sqlite")).openWriter()
const ops = new MailboxScheduler(db, { configRevision: "a".repeat(64) })
const actor = { sessionId: "00000000-0000-4000-8000-000000000001", teammateId: "00000000-0000-4000-8000-000000000002" }
const target = { sessionId: "00000000-0000-4000-8000-000000000001", teammateId: "00000000-0000-4000-8000-000000000003" }
for (;;) {
  ops.execute({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation,
    configRevision: "a".repeat(64), caller: { mode: "explicit" }, op: "send", input: { actor, targets: [target],
      body: "crash storm", subject: null, priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } })
}

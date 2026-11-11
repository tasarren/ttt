import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test } from "vitest"
import type { TestContext } from "vitest"

import { MailboxOperations, OperationError, QueryName, openWriter } from "../src/index.ts"
import type { DirectoryDataV1, ObservedResultV1, QueryV1 } from "../src/index.ts"

const NOW = "2026-11-11T12:00:00.000Z"
const CONFIG = "b".repeat(64)
const ALPHA = { sessionId: "00000000-0000-4000-8000-000000000011", teammateId: "00000000-0000-4000-8000-000000000012" }
const BETA = { sessionId: "00000000-0000-4000-8000-000000000013", teammateId: "00000000-0000-4000-8000-000000000014" }

async function fixture(t: TestContext) {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-observe-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.onTestFinished(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  db.write((tx) => {
    tx.run(sql`insert into sessions values (${ALPHA.sessionId},'Alpha','alpha',${NOW}),(${BETA.sessionId},'Beta','beta',${NOW})`)
    tx.run(sql`insert into teammates values
      (${ALPHA.teammateId},${ALPHA.sessionId},'Ann','ann','tmux',${NOW}),
      (${BETA.teammateId},${BETA.sessionId},'Bob','bob','tmux',${NOW})`)
    tx.run(sql`insert into runtime_bindings values (${randomUUID()},${ALPHA.teammateId},'tmux','{"version":1}',1,${NOW})`)
    return { value: undefined, changed: true }
  })
  const mail = new MailboxOperations(db, { configRevision: CONFIG })
  mail.execute({
    v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: CONFIG,
    caller: { mode: "explicit" }, op: "send", input: {
      actor: BETA, targets: [ALPHA], body: "x", subject: null, priority: "normal", replyExpected: true,
      replaceKey: null, ttlSeconds: null, audit: null,
    },
  }, NOW)
  const query = (session: string | null): QueryV1 => ({ v: 1, queryVersion: 1, callId: randomUUID(), incarnation: db.incarnation, op: QueryName.Directory, input: { session } })
  return { db, mail, query }
}

function directory(result: ObservedResultV1): DirectoryDataV1 {
  assert.equal(result.op, "directory")
  return result.data
}

test("directory returns IDs, active bindings and eligible unread counts without changing receipts", async(t) => {
  const { db, mail, query } = await fixture(t)
  const before = db.read((tx) => tx.all(sql`select * from receipts order by message_id,recipient_id`))
  const all = directory(mail.query(query(null), NOW))
  assert.deepEqual(all.sessions.map((session) => [session.name, session.key]), [["Alpha", "alpha"], ["Beta", "beta"]])
  assert.deepEqual(all.teammates.map((teammate) => [teammate.name, teammate.origin]), [["Ann", "tmux"], ["Bob", "tmux"]])
  assert.deepEqual(all.bindings, [{ teammateId: ALPHA.teammateId, kind: "tmux", descriptor: "{\"version\":1}" }])
  assert.deepEqual(all.unread, [{ teammateId: ALPHA.teammateId, count: 1 }])
  const alpha = directory(mail.query(query("ALPHA"), NOW))
  assert.deepEqual(alpha.sessions.map((session) => session.id), [ALPHA.sessionId])
  assert.deepEqual(alpha.teammates.map((teammate) => teammate.id), [ALPHA.teammateId])
  assert.deepEqual(directory(mail.query(query("missing"), NOW)), { sessions: [], teammates: [], bindings: [], unread: [] })
  assert.deepEqual(db.read((tx) => tx.all(sql`select * from receipts order by message_id,recipient_id`)), before)
})

test("directory rejects a malformed session filter before reading", async(t) => {
  const { mail, query } = await fixture(t)
  assert.throws(() => mail.query({ ...query(null), input: { session: "not a name" } }, NOW), (error: unknown) => error instanceof OperationError && error.code === "INVALID_REQUEST")
  assert.throws(() => mail.query({ ...query(null), input: { session: null, extra: true } }, NOW), (error: unknown) => error instanceof OperationError && error.code === "UNKNOWN_FIELD")
})

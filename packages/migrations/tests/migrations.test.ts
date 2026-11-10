import assert from "node:assert/strict"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, test } from "vitest"
import { Board, MessageKind, MessagePriority } from "@ttt/board"
import type { SendOptions } from "@ttt/board"

import { CURRENT_SCHEMA_VERSION, MIGRATION_STEPS, migrateSession } from "../src/index.ts"

const sessionRoot = await mkdtemp(join(tmpdir(), "ttt-migrate-"))
afterAll(async() => { await rm(sessionRoot, { recursive: true, force: true }) })
const NORMAL: SendOptions = { kind: MessageKind.Message, priority: MessagePriority.Normal, replyExpected: true }
const LOCK = { timeoutMs: 2_000, staleMs: 60_000 }

test("legacy JSON manifest, dry-run, migrate, rerun and newer-than-code refusal", async() => {
  assert.deepEqual(MIGRATION_STEPS.map((step) => [step.from, step.to]), [[4, 5], [5, 6], [6, 7]])
  assert.equal(CURRENT_SCHEMA_VERSION, 7)
  const board = new Board({ sessionRoot, notifySeconds: 0, lock: LOCK })
  const first = await board.send("A", ["B"], "q", NORMAL)
  await board.send("B", ["A"], "a", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: first.message.messageId })
  await rm(join(sessionRoot, "threads"), { recursive: true, force: true })
  await writeFile(join(sessionRoot, "state", "panes.json"), "{}")
  await assert.rejects(board.thread(first.message.messageId), /run ttt migrate/)
  const boards = { sessionRoot, lock: LOCK }
  for (let run = 0; run < 2; run += 1) {
    const dry = await migrateSession(boards, { dryRun: true })
    assert.deepEqual([dry.from, dry.to, dry.threads, dry.mailboxes, dry.files], [4, 7, 1, 2, 1], "dry-run writes nothing")
  }
  const done = await migrateSession(boards, { dryRun: false })
  assert.deepEqual([done.threads, done.mailboxes, done.files], [1, 2, 1])
  const again = await migrateSession(boards, { dryRun: false })
  assert.deepEqual([again.from, again.to, again.threads, again.files], [7, 7, 0, 0])
  await assert.rejects(access(join(sessionRoot, "state", "panes.json")))
  assert.equal((await board.thread(first.message.messageId)).length, 2)
  await board.setSchemaVersion(99)
  await assert.rejects(migrateSession(boards, { dryRun: false }), /newer than this ttt/)
})

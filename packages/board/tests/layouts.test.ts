import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import { test } from "vitest"
import type { TestContext } from "vitest"

import { LayoutOperations, SavedRecordError, SavedRecordErrorCode, canonicalJson, openWriter } from "../src/index.ts"
import type { BoardDatabase } from "../src/index.ts"

const NOW = "2026-11-10T12:00:00.000Z"
const LATER = "2026-11-10T12:00:01.000Z"
const LAYOUT_JSONC = `{
  // hand-edited comment survives
  "version": 1,
  "session": "A",
  "profile": "agents",
  "windows": [{ "name": "A", "panes": [{ "command": null, "agent": true }] }],
}
`
const LAYOUT_DATA = canonicalJson({
  version: 1, session: "A", profile: "agents",
  windows: [{ name: "A", panes: [{ command: null, agent: true }] }],
})
const RECORD_JSON = `${JSON.stringify({ version: 1, session: "A", profile: "agents", hookBin: "/bin/ttt", layout: "A", createdAt: NOW }, null, 2)}\n`
const RECORD_DATA = canonicalJson({ version: 1, session: "A", profile: "agents", hookBin: "/bin/ttt", layout: "A", createdAt: NOW })

async function fixture(t: TestContext): Promise<{ db: BoardDatabase; records: LayoutOperations }> {
  const scratch = fileURLToPath(new URL("../../../.orchestrator/tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, "ttt-layouts-"))
  const db = openWriter(join(home, "ttt.sqlite"))
  t.onTestFinished(async() => { db.close(); await rm(home, { recursive: true, force: true }) })
  return { db, records: new LayoutOperations(db) }
}

const coded = (code: SavedRecordErrorCode) => (error: unknown) => error instanceof SavedRecordError && error.code === code

test("create, read and list a layout with exact JSONC bytes and canonical data", async(t) => {
  const { records } = await fixture(t)
  const created = records.putLayout("A", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA, sourceSession: "A" }, NOW)
  assert.equal(created.revision, 1)
  assert.equal(created.content, LAYOUT_JSONC, "comments and formatting survive")
  assert.equal(created.data, LAYOUT_DATA)
  assert.equal(created.sourceSession, "A")
  assert.equal(created.createdAt, NOW)
  assert.deepEqual(records.readLayout("A"), created)
  assert.deepEqual(records.listLayouts().map((layout) => [layout.name, layout.revision]), [["A", 1]])
  assert.equal(records.readLayout("missing"), undefined)
})

test("create-only, update-at-revision and conflict leave the stored record unchanged", async(t) => {
  const { records } = await fixture(t)
  records.putLayout("A", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA }, NOW)
  const nextContent = `${LAYOUT_JSONC.slice(0, -2)}\n\n`
  const nextData = canonicalJson({ ...JSON.parse(LAYOUT_DATA) as object, profile: "other" })
  assert.throws(() => records.putLayout("A", { version: 1, content: nextContent, data: nextData }, LATER), coded(SavedRecordErrorCode.RevisionConflict))
  assert.equal(records.readLayout("A")?.content, LAYOUT_JSONC, "a create-only collision changes nothing")
  assert.throws(() => records.putLayout("A", { version: 1, content: nextContent, data: nextData, expectedRevision: 9 }, LATER), coded(SavedRecordErrorCode.RevisionConflict))
  const updated = records.putLayout("A", { version: 1, content: nextContent, data: nextData, expectedRevision: 1, sourceSession: "B" }, LATER)
  assert.equal(updated.revision, 2)
  assert.equal(updated.createdAt, NOW)
  assert.equal(updated.updatedAt, LATER)
  assert.equal(updated.sourceSession, "B")
  assert.equal(records.readLayout("A")?.content, nextContent)
  assert.throws(() => records.putLayout("A", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA, expectedRevision: 1 }, LATER), coded(SavedRecordErrorCode.RevisionConflict))
  assert.equal(records.readLayout("A")?.revision, 2, "a stale revision cannot overwrite")
})

test("invalid names, versions and non-canonical data refuse before a write", async(t) => {
  const { records } = await fixture(t)
  const invalid = (name: string, input: { version: number; content: string; data: string }) => {
    return () => records.putLayout(name, input as { version: 1; content: string; data: string })
  }
  assert.throws(invalid("bad name", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA }), coded(SavedRecordErrorCode.Invalid))
  assert.throws(invalid("A", { version: 2, content: LAYOUT_JSONC, data: LAYOUT_DATA }), coded(SavedRecordErrorCode.Invalid))
  assert.throws(invalid("A", { version: 1, content: "", data: LAYOUT_DATA }), coded(SavedRecordErrorCode.Invalid))
  assert.throws(invalid("A", { version: 1, content: LAYOUT_JSONC, data: "not json" }), coded(SavedRecordErrorCode.Invalid))
  assert.throws(invalid("A", { version: 1, content: LAYOUT_JSONC, data: JSON.stringify(JSON.parse(LAYOUT_DATA), null, 2) }), coded(SavedRecordErrorCode.Invalid))
  assert.deepEqual(records.listLayouts(), [])
})

test("session records keep their own revisions and exact source text", async(t) => {
  const { records } = await fixture(t)
  const created = records.putSessionRecord("A", { version: 1, content: RECORD_JSON, data: RECORD_DATA }, NOW)
  assert.equal(created.revision, 1)
  assert.equal(created.content, RECORD_JSON)
  assert.deepEqual(records.readSessionRecord("A"), created)
  assert.deepEqual(records.listSessionRecords().map((record) => [record.session, record.revision]), [["A", 1]])
  assert.equal(records.readSessionRecord("missing"), undefined)
  assert.throws(() => records.putSessionRecord("A", { version: 1, content: RECORD_JSON, data: RECORD_DATA }, LATER), coded(SavedRecordErrorCode.RevisionConflict))
  const updated = records.putSessionRecord("A", { version: 1, content: RECORD_JSON, data: RECORD_DATA, expectedRevision: 1 }, LATER)
  assert.equal(updated.revision, 2)
  assert.equal(updated.createdAt, NOW)
  assert.equal(updated.updatedAt, LATER)
  assert.equal(records.readLayout("A"), undefined, "record kinds stay independent")
})

test("listing orders by key and does not count a refused write", async(t) => {
  const { db, records } = await fixture(t)
  records.putLayout("B", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA }, NOW)
  records.putLayout("a", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA }, NOW)
  const readCount = (): number => db.read((tx) => tx.get<{ n: number }>(sql`select write_count as n from store_meta`)?.n ?? -1)
  assert.equal(readCount(), 2)
  assert.throws(() => records.putLayout("a", { version: 1, content: LAYOUT_JSONC, data: LAYOUT_DATA }, LATER), coded(SavedRecordErrorCode.RevisionConflict))
  assert.equal(readCount(), 2, "refusal and observation do not advance the newer-write counter")
  assert.deepEqual(records.listLayouts().map((layout) => layout.name), ["B", "a"], "SQLite text order is deterministic")
})

import assert from "node:assert/strict"
import fsSync from "node:fs"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { crc32, inflateRawSync } from "node:zlib"
import { afterAll, test, vi } from "vitest"
import { Board, ForceRefusedError, ImportStoreError, MessageKind, MessagePriority, ReceiptState, openReader, openWriter } from "@ttt/board"
import type { SendOptions } from "@ttt/board"

import { cleanupLegacy } from "../src/legacy/cleanup.ts"
import { legacySourceDigest } from "../src/legacy/digest.ts"
import { SourceOutcome, scanBoards } from "../src/legacy/scan.ts"
import type { LegacyScan } from "../src/legacy/scan.ts"
import { importBoards } from "../src/import.ts"

const scratch = await mkdtemp(join(tmpdir(), "ttt-import-"))
afterAll(async() => { await rm(scratch, { recursive: true, force: true }) })
const NORMAL: SendOptions = { kind: MessageKind.Message, priority: MessagePriority.Normal, replyExpected: true }
const LOCK = { timeoutMs: 2_000, staleMs: 60_000 }
const NOW = "2026-10-24T00:00:00.000Z"
const sha = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex")

const digests = async(root: string): Promise<Map<string, string>> => new Map(await Promise.all((await readdir(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map(async(entry) => [relative(root, join(entry.parentPath, entry.name)), sha(await readFile(join(entry.parentPath, entry.name)))] as const)))

/** Writes one hand-made v0.2.0 message and its receipt. */
async function legacy(boards: string, session: string, n: number, from: string, to: string): Promise<void> {
  const id = `ttt-20261001-120000-0000000${String(n)}`
  const at = `2026-10-01T12:0${String(n)}:00.000Z`
  await mkdir(join(boards, session, "messages", "20261001"), { recursive: true })
  await writeFile(join(boards, session, "messages", "20261001", `${id}.json`), JSON.stringify({ boardVersion: 7, messageId: id, threadId: id,
    kind: "message", timestamp: at, from, recipients: [to], replyExpected: true, priority: "normal", body: "hello" }))
  await mkdir(join(boards, session, "mailboxes", to), { recursive: true })
  await writeFile(join(boards, session, "mailboxes", to, `${id}.json`), JSON.stringify({ receiptVersion: 1, messageId: id, recipient: to, enqueuedAt: at, state: "unread" }))
}

async function history(): Promise<{ root: string; boards: string; work: Board; pruned: { lost: string; middle: string; replacement: string } }> {
  const root = await mkdtemp(join(scratch, "home-"))
  const boards = join(root, "boards")
  const work = new Board({ sessionRoot: join(boards, "work"), notifySeconds: 0, lock: LOCK })
  const actor = { window: "B-window", session: "work" }
  const lost = await work.send("A", ["B"], "lost root", { ...NORMAL, subject: "  topic  " })
  await work.ack("B", lost.message.messageId, "seen", actor)
  await work.send("B", ["A"], "reply to a lost root", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: lost.message.messageId })
  const kept = await work.send("A", ["B"], "kept root", NORMAL)
  const middle = await work.send("B", ["A"], "middle", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: kept.message.messageId })
  await work.ack("A", middle.message.messageId)
  await work.send("A", ["B"], "tail", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: middle.message.messageId })
  await work.send("A", ["B", "C"], "old status", { ...NORMAL, replaceKey: "status", ttlMs: 60_000 })
  const replacement = await work.send("A", ["C"], "new status", { ...NORMAL, replaceKey: "status", priority: MessagePriority.Urgent })
  await work.ack("C", replacement.message.messageId)
  await work.read("B", { max: 1, peek: false, latest: false, actor })
  await work.prune({ olderThanMs: 0, dryRun: false })
  const cancelled = await work.send("A", ["C"], "never mind", NORMAL)
  await work.cancel(cancelled.message.messageId, "A", { window: "A", session: "work" })
  const acked = await work.send("A", ["B", "C"], "keep first ACK facts", NORMAL)
  await work.ack("C", acked.message.messageId, "first note", { window: "C-seat", session: "original" })
  await writeFile(join(root, "settings.json"), "{ \"readMax\": 5 }")
  return { root, boards, work, pruned: { lost: lost.message.messageId, middle: middle.message.messageId, replacement: replacement.message.messageId } }
}

test("ACC-28 import keeps every field and source byte, capitalizes/suffixes names, reports orphans and refuses bad input", async() => {
  const { root, boards, pruned } = await history()
  await legacy(boards, "demo", 1, "MIKE", "lead")
  await legacy(boards, "demo", 2, "mike", "MIKE-1")
  await legacy(boards, "DEMO", 3, "ttt", "TTT")
  await mkdir(join(boards, "demo", "mailboxes", "C"))
  await writeFile(join(boards, "demo", "mailboxes", "C", "ttt-20261001-120000-000000fe.json"), JSON.stringify({ receiptVersion: 1,
    messageId: "ttt-20261001-120000-000000fe", recipient: "C", enqueuedAt: "2026-10-01T12:00:00.000Z", state: "unread" }))
  const before = await digests(boards)
  const scan = scanBoards(boards)
  assert.equal(scan.entries.find((entry) => entry.path === "demo/mailboxes/C/ttt-20261001-120000-000000fe.json")?.reason,
    "orphan unread receipt; its message is missing, dropped (DEC-114)")
  const session: LegacyScan["sessions"][number] | undefined = scan.sessions.find((item) => item.messages.some((m) => m.body === "tail"))
  assert.ok(session)
  for (const gone of Object.values(pruned)) assert.equal(session.messages.some((item) => item.messageId === gone), false)
  const projections: unknown[] = []
  for (const name of ["first.sqlite", "second.sqlite"]) {
    const imported = importBoards({ boardsRoot: boards, databasePath: join(root, name), now: NOW })
    const map = (items: { source: string; target: string }[]): Record<string, string> => Object.fromEntries(items.map((item) => [item.source, item.target]))
    const members = (s: string): Record<string, string> => map(imported.mapping.teammates.filter((item) => item.session === s))
    assert.deepEqual(map(imported.mapping.sessions), { work: "Work", demo: "Demo", DEMO: "Demo-1" })
    assert.deepEqual(members("demo"), { MIKE: "Mike", lead: "Lead", "MIKE-1": "Mike-1", mike: "Mike-2", C: "C" })
    assert.deepEqual(members("DEMO"), { TTT: "Ttt", ttt: "Ttt-1" })
    const teammate = (n: string): string | undefined => imported.mapping.teammates.find((item) => item.session === "work" && item.source === n)?.id
    const db = openReader(join(root, name))
    const stored = db.read((tx) => ({ messages: tx.all("select * from messages order by store_seq"), receipts: tx.all("select * from receipts"),
      recipients: tx.all("select * from message_recipients order by message_id,position"), meta: tx.get("select write_count from store_meta") }))
    db.close()
    assert.deepEqual(stored.meta, { write_count: 0 })
    assert.deepEqual(new Set(stored.receipts.map((item) => item["state"])), new Set(Object.values(ReceiptState)))
    for (const item of session.messages) {
      const raw = JSON.parse(await readFile(join(boards, "work", "messages", item.messageId.slice(4, 12), `${item.messageId}.json`), "utf8")) as Record<string, unknown>
      const { body, ...meta } = raw
      const row: Record<string, unknown> | undefined = stored.messages.find((record) => record["id"] === item.messageId)
      assert.ok(row)
      assert.deepEqual(JSON.parse(String(row["source_meta"])), meta)
      assert.equal(row["sender_id"], teammate(String(raw["from"])))
      for (const [column, field] of [["body", "body"], ["thread_id", "threadId"], ["created_at", "timestamp"], ["in_reply_to", "inReplyTo"],
        ["replace_key", "replaceKey"], ["subject", "subject"], ["expires_at", "expiresAt"], ["priority", "priority"]] as const) assert.equal(row[column], field === "body" ? body : raw[field] ?? null, column)
      assert.deepEqual(stored.recipients.filter((r) => r["message_id"] === item.messageId).map((r) => r["teammate_id"]), (raw["recipients"] as string[]).map(teammate))
    }
    for (const item of session.receipts) {
      const text = await readFile(join(boards, "work", "mailboxes", item.recipient, `${item.messageId}.json`), "utf8")
      const raw = JSON.parse(text) as Record<string, unknown>
      const row: Record<string, unknown> | undefined = stored.receipts.find((r) => r["message_id"] === item.messageId && r["recipient_id"] === teammate(item.recipient))
      assert.ok(row)
      assert.equal(row["source_record"], text)
      for (const [column, field] of [["state", "state"], ["mailbox_seq", "seq"], ["acked_at", "ackedAt"], ["ack_note", "ackNote"], ["superseded_by", "supersededBy"]] as const) assert.equal(row[column], raw[field] ?? null, column)
      assert.equal(row["read_by_window"], (raw["readBy"] as { window?: string } | undefined)?.window ?? null)
    }
    projections.push(stored.messages.map((m) => [m["id"], m["body"]]))
  }
  assert.deepEqual(projections[0], projections[1])
  assert.deepEqual(await digests(boards), before)
  await writeFile(join(boards, "demo", "messages", "20261001", "ttt-20261001-120000-0000000a.json"), "{bad")
  assert.ok(scanBoards(boards).entries.some((entry) => entry.outcome === SourceOutcome.Blocking && entry.path.endsWith("0000000a.json")))
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: join(root, "third.sqlite"), now: NOW }))
  assert.equal(fsSync.existsSync(join(root, "third.sqlite")), false)
})

test("ACC-29 failed import leaves nothing; normal repeat refuses; force rebuilds, then refuses after a newer write", async() => {
  const { root, boards } = await history()
  const path = join(root, "ttt.sqlite")
  // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
  const prepare = DatabaseSync.prototype.prepare
  const mock = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, statement: string) {
    if (statement.startsWith("insert into \"messages\"")) throw new Error("injected import failure")
    return prepare.call(this, statement)
  })
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: NOW }), (error: unknown) => error instanceof ImportStoreError && !error.committed)
  mock.mockRestore()
  assert.deepEqual((await readdir(root)).sort(), ["boards", "settings.json"])
  const first = importBoards({ boardsRoot: boards, databasePath: path, now: NOW })
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: NOW }), /already exists/)
  const incarnation = (): unknown => { const db = openReader(path); try { return db.read((tx) => tx.get("select incarnation from store_meta")) } finally { db.close() } }
  const old = incarnation()
  const rebuilt = importBoards({ boardsRoot: boards, databasePath: path, now: "2026-10-25T00:00:00.000Z", force: true })
  assert.deepEqual([rebuilt.sourceDigest, rebuilt.counts], [first.sourceDigest, first.counts])
  assert.notDeepEqual(incarnation(), old)
  // A runtime row the sources cannot recreate refuses force even with `write_count = 0`.
  const raw = new DatabaseSync(path)
  raw.prepare("insert into layouts values ('Main', 1, 1, '{}', '{}', null, ?, ?)").run(NOW, NOW)
  raw.close()
  const layout = await readFile(path)
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: NOW, force: true }), (error: unknown) => error instanceof ForceRefusedError && /1 layouts row after the import/.test(error.message))
  assert.deepEqual(await readFile(path), layout)
  const cleared = new DatabaseSync(path)
  cleared.exec("delete from layouts")
  cleared.close()
  const writer = openWriter(path)
  writer.write((tx) => ({ value: tx.run("update receipts set state = 'acked'"), changed: true }))
  writer.close()
  const bytes = await readFile(path)
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: NOW, force: true }), /force refused: 1 write after the import/)
  assert.deepEqual(await readFile(path), bytes)
})

/** Independent ZIP32 reader: walks the central directory, inflates and re-checks each CRC. */
function unzip(bytes: Buffer): Map<string, Buffer> {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let offset = bytes.readUInt32LE(end + 16)
  const files = new Map<string, Buffer>()
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index += 1) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50)
    const nameLength = bytes.readUInt16LE(offset + 28)
    const local = bytes.readUInt32LE(offset + 42)
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    const body = inflateRawSync(bytes.subarray(start, start + bytes.readUInt32LE(offset + 20)))
    assert.equal(crc32(body), bytes.readUInt32LE(offset + 16))
    files.set(bytes.toString("utf8", offset + 46, offset + 46 + nameLength), body)
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
  }
  return files
}

test("ACC-30 cleanup needs consent and unchanged sources; a corrupted ZIP stops deletion; a verified ZIP holds every byte", async() => {
  const { root, boards, work } = await history()
  const options = { backup: true, cleanup: true, expectedSourceDigest: legacySourceDigest(boards).digest }
  const before = await digests(root)
  const real = fsSync.writeFileSync
  vi.spyOn(fsSync, "writeFileSync").mockImplementation((path: Parameters<typeof real>[0], data: Parameters<typeof real>[1], opts?: Parameters<typeof real>[2]) => {
    const buffer = Buffer.from(data as Uint8Array)
    if (String(path).endsWith(".zip")) buffer.writeUInt16LE(0, buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10)
    real(path, String(path).endsWith(".zip") ? buffer : data, opts)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => cleanupLegacy(root, { ...options, now: "2026-10-23T00:00:00.000Z", consent: "yes" }), /central directory method is not deflate|published archive differs/)
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports() }
  for (const zip of (await readdir(root)).filter((name) => name.endsWith(".zip"))) await rm(join(root, zip))
  assert.deepEqual(await digests(root), before)
  const declined = cleanupLegacy(root, { ...options, now: NOW, consent: "none" })
  assert.deepEqual([declined.removed, declined.retained, /--cleanup/.test(declined.guidance)], [[], true, true])
  await rm(declined.backup?.path ?? "")
  assert.deepEqual(await digests(root), before)
  await work.send("A", ["B"], "late arrival", NORMAL)
  assert.throws(() => cleanupLegacy(root, { ...options, now: NOW, consent: "yes" }), /sources changed after the import/)
  const after = await digests(root)
  const done = cleanupLegacy(root, { ...options, expectedSourceDigest: legacySourceDigest(boards).digest, now: NOW, consent: "yes" })
  assert.ok(done.backup && done.removed.join() === "boards,settings.json")
  const archive = unzip(await readFile(done.backup.path))
  for (const [path, digest] of after) assert.equal(sha(archive.get(path) ?? ""), digest, path)
  assert.deepEqual(await readdir(root), [done.backup.path.split("/").at(-1)])
})

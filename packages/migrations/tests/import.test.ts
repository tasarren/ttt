import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"

import { Board, ImportStoreError, MessageKind, MessagePriority, ReceiptState, openReader, openWriter } from "@ttt/board"
import type { SendOptions } from "@ttt/board"

import { planImport } from "../src/legacy/plan.ts"
import { SourceOutcome, scanBoards } from "../src/legacy/scan.ts"
import type { LegacyScan } from "../src/legacy/scan.ts"
import { importBoards } from "../src/import.ts"

const scratch = await mkdtemp(join(tmpdir(), "ttt-import-"))
after(async() => { await rm(scratch, { recursive: true, force: true }) })

const NORMAL: SendOptions = { kind: MessageKind.Message, priority: MessagePriority.Normal, replyExpected: true }
const LOCK = { timeoutMs: 2_000, staleMs: 60_000 }
const ID = "ttt-20261001-120000-0000000a"

async function home(): Promise<string> {
  const root = await mkdtemp(join(scratch, "case-"))
  const boards = join(root, "boards")
  await mkdir(boards)
  return boards
}

function board(boards: string, session: string): Board {
  return new Board({ sessionRoot: join(boards, session), notifySeconds: 0, lock: LOCK })
}

async function digests(root: string, base = ""): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  for (const entry of await readdir(join(root, base), { withFileTypes: true })) {
    const path = base === "" ? entry.name : `${base}/${entry.name}`
    if (entry.isDirectory()) {
      result.set(`${path}/`, "dir")
      for (const [key, value] of await digests(root, path)) result.set(key, value)
    } else if (entry.isSymbolicLink()) {
      result.set(path, `link:${await readlink(join(root, path))}`)
    } else {
      result.set(path, createHash("sha256").update(await readFile(join(root, path))).digest("hex"))
    }
  }
  return result
}

function blocking(scan: LegacyScan): string[] {
  return scan.entries.filter((entry) => entry.outcome === SourceOutcome.Blocking).map((entry) => `${entry.path}: ${entry.reason}`)
}

/** Writes one hand-made v0.2.0 message and its receipts, for shapes the current writer cannot produce. */
async function legacy(boards: string, session: string, message: Record<string, unknown>, receipts: Record<string, unknown>[]): Promise<void> {
  const id = String(message["messageId"])
  const day = id.slice(4, 12)
  await mkdir(join(boards, session, "messages", day), { recursive: true })
  await writeFile(join(boards, session, "messages", day, `${id}.json`), JSON.stringify(message))
  for (const receipt of receipts) {
    const dir = join(boards, session, "mailboxes", String(receipt["recipient"]))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${id}.json`), JSON.stringify(receipt))
  }
}

function message(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    boardVersion: 7, messageId: ID, threadId: ID, kind: "message", timestamp: "2026-10-01T12:00:00.000Z",
    from: "A", recipients: ["B"], replyExpected: true, priority: "normal", body: "hello", ...fields,
  }
}

function receipt(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { receiptVersion: 1, messageId: ID, recipient: "B", enqueuedAt: "2026-10-01T12:00:00.000Z", state: "unread", ...fields }
}

test("real v0.2.0 history keeps every field, raw pruned references and the source bytes", async() => {
  const boards = await home()
  const work = board(boards, "work")
  const actor = { window: "B-window", session: "work" }

  // Absent root: B ACKs the root, so prune removes it while A's reply mail survives.
  const lost = await work.send("A", ["B"], "lost root", { ...NORMAL, subject: "  topic  " })
  await work.ack("B", lost.message.messageId, "seen", actor)
  const orphanReply = await work.send("B", ["A"], "reply to a lost root", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: lost.message.messageId })
  // Absent parent: the root survives, the ACKed middle reply is pruned.
  const root = await work.send("A", ["B"], "kept root", NORMAL)
  const middle = await work.send("B", ["A"], "middle", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: root.message.messageId })
  await work.ack("A", middle.message.messageId, undefined, { window: "A", session: "work" })
  const tail = await work.send("A", ["B"], "tail", { ...NORMAL, kind: MessageKind.Reply, inReplyTo: middle.message.messageId })
  // Absent replacement: C's copy is superseded by a message that C then ACKs and prune removes.
  const replaced = await work.send("A", ["B", "C"], "old status", { ...NORMAL, replaceKey: "status", ttlMs: 60_000 })
  const replacement = await work.send("A", ["C"], "new status", { ...NORMAL, replaceKey: "status", priority: MessagePriority.Urgent })
  await work.ack("C", replacement.message.messageId)
  // Read and cancel facts with detected actors.
  await work.read("B", { max: 1, peek: false, latest: false, actor })
  await work.prune({ olderThanMs: 0, dryRun: false })
  // Cancel after prune: an all-cancelled message is terminal and prune would remove it.
  const cancelled = await work.send("A", ["C"], "never mind", NORMAL)
  await work.cancel(cancelled.message.messageId, "A", { window: "A", session: "work" })
  const keptAck = await work.send("A", ["B", "C"], "keep first ACK facts", NORMAL)
  await work.ack("C", keptAck.message.messageId, "first note", { window: "C-seat", session: "original" })

  const before = await digests(boards)
  const scan = scanBoards(boards)
  assert.deepEqual(await digests(boards), before)
  assert.deepEqual(blocking(scan), [])

  const [session] = scan.sessions
  assert.ok(session !== undefined)
  const ids = new Set(session.messages.map((item) => item.messageId))
  for (const gone of [lost, middle, replacement]) assert.equal(ids.has(gone.message.messageId), false)

  const reply = session.messages.find((item) => item.messageId === orphanReply.message.messageId)
  assert.ok(reply !== undefined)
  assert.equal(reply.threadId, lost.message.messageId)
  assert.equal(reply.inReplyTo, lost.message.messageId)
  const parentless = session.messages.find((item) => item.messageId === tail.message.messageId)
  assert.ok(parentless !== undefined)
  assert.equal(parentless.threadId, root.message.messageId)
  assert.equal(parentless.inReplyTo, middle.message.messageId)
  const superseded = session.receipts.find((item) => item.messageId === replaced.message.messageId && item.recipient === "C")
  assert.ok(superseded !== undefined)
  assert.equal(superseded.state, ReceiptState.Superseded)
  assert.equal(superseded.supersededBy, replacement.message.messageId)

  const databasePath = join(dirname(boards), "ttt.sqlite")
  const imported = importBoards({ boardsRoot: boards, databasePath, now: IMPORT_TIME })
  const db = openReader(databasePath)
  const stored = (() => {
    try {
      return db.read((tx) => ({
        messages: tx.all("select * from messages order by store_seq"),
        recipients: tx.all("select * from message_recipients order by message_id,position"),
        receipts: tx.all("select * from receipts order by message_id,recipient_id"),
        threads: tx.all("select * from threads order by id"),
      }))
    } finally { db.close() }
  })()
  const teammateId = (name: string): string => {
    const mapped = imported.mapping.teammates.find((item) => item.session === "work" && item.source === name)
    assert.ok(mapped)
    return mapped.id
  }
  assert.deepEqual(stored.messages.map((item) => item["id"]), session.messages.map((item) => item.messageId))
  assert.equal(stored.receipts.length, session.receipts.length)
  assert.deepEqual(new Set(stored.receipts.map((item) => item["state"])), new Set(Object.values(ReceiptState)))
  assert.equal(stored.threads.find((item) => item["id"] === lost.message.messageId)?.["creator_session_id"], null)
  assert.equal(stored.threads.find((item) => item["id"] === root.message.messageId)?.["creator_session_id"], imported.mapping.sessions[0]?.id)

  // Each surviving file round-trips exactly through its retained source columns.
  for (const item of session.messages) {
    const raw = JSON.parse(await readFile(join(boards, "work", "messages", item.messageId.slice(4, 12), `${item.messageId}.json`), "utf8")) as Record<string, unknown>
    const { body, ...meta } = raw
    assert.equal(item.body, body)
    assert.deepEqual(JSON.parse(item.sourceMeta), meta)
    assert.equal(item.createdAt, raw["timestamp"])
    assert.equal(item.expiresAt, raw["expiresAt"] ?? null)
    const row = stored.messages.find((record) => record["id"] === item.messageId)
    assert.ok(row)
    assert.equal(row["body"], body)
    assert.equal(row["sender_id"], teammateId(String(raw["from"])))
    assert.equal(row["reply_expected"], Number(raw["replyExpected"]))
    for (const [column, field] of [["thread_id", "threadId"], ["created_at", "timestamp"], ["kind", "kind"], ["priority", "priority"],
      ["in_reply_to", "inReplyTo"], ["replace_key", "replaceKey"], ["subject", "subject"], ["expires_at", "expiresAt"]] as const) {
      assert.equal(row[column], raw[field] ?? null, column)
    }
    assert.deepEqual(JSON.parse(String(row["source_meta"])), meta)
    assert.deepEqual(stored.recipients.filter((record) => record["message_id"] === item.messageId).map((record) => record["teammate_id"]),
      (raw["recipients"] as string[]).map(teammateId))
  }
  for (const item of session.receipts) {
    const path = join(boards, "work", "mailboxes", item.recipient, `${item.messageId}.json`)
    const text = await readFile(path, "utf8")
    assert.equal(item.sourceRecord, text)
    const raw = JSON.parse(text) as Record<string, unknown>
    assert.equal(item.seq, raw["seq"] ?? null)
    assert.deepEqual(item.readBy, raw["readBy"] ?? null)
    assert.deepEqual(item.ackedBy, raw["ackedBy"] ?? null)
    assert.deepEqual(item.cancelledBy, raw["cancelledBy"] ?? null)
    assert.equal(item.ackNote, raw["ackNote"] ?? null)
    const row = stored.receipts.find((record) => record["message_id"] === item.messageId && record["recipient_id"] === teammateId(item.recipient))
    assert.ok(row)
    assert.equal(row["source_record"], text)
    for (const [column, field] of [["state", "state"], ["mailbox_seq", "seq"], ["enqueued_at", "enqueuedAt"], ["notified_at", "notifiedAt"],
      ["read_at", "readAt"], ["acked_at", "ackedAt"], ["cancelled_at", "cancelledAt"], ["superseded_at", "supersededAt"],
      ["ack_note", "ackNote"], ["superseded_by", "supersededBy"]] as const) assert.equal(row[column], raw[field] ?? null, column)
    for (const [prefix, field] of [["read_by", "readBy"], ["acked_by", "ackedBy"], ["cancelled_by", "cancelledBy"]] as const) {
      const actor = raw[field] as { session: string; window: string } | undefined
      assert.equal(row[`${prefix}_session`], actor?.session ?? null)
      assert.equal(row[`${prefix}_window`], actor?.window ?? null)
    }
  }
  assert.deepEqual(session.receipts.find((item) => item.readBy !== null)?.readBy, actor)
  assert.ok(session.receipts.some((item) => item.state === ReceiptState.Cancelled && item.cancelledBy?.window === "A"))

  // Pruned terminal receipts leave no orphan files; derived state files are reported, not imported.
  assert.ok(scan.entries.some((entry) => entry.kind === "seq-counter" && entry.outcome === SourceOutcome.Derived))
  assert.ok(scan.entries.every((entry) => entry.outcome !== SourceOutcome.Imported || entry.sha256?.length === 64))
  assert.deepEqual(await digests(boards), before)
})

test("imported facts stay as written: absent sequence, signed sequence, missing timestamps and offsets", async() => {
  const boards = await home()
  await legacy(boards, "s", message({ timestamp: "2026-10-01T14:00:00+02:00", expiresAt: "2026-10-01T12:30:00Z" }), [
    receipt({ state: "acked", seq: -3, ackNote: "", readBy: { window: "w", session: "s" } }),
    receipt({ recipient: "C", state: "superseded" }),
  ])
  // A receipt whose recipient is outside the audience is not silently attached.
  const scan = scanBoards(boards)
  assert.deepEqual(blocking(scan), ["s/mailboxes/C/ttt-20261001-120000-0000000a.json: receipt recipient is not in the message audience"])

  const fixed = await home()
  await legacy(fixed, "s", message({ recipients: ["B", "C"], timestamp: "2026-10-01T14:00:00+02:00", expiresAt: "2026-10-01T12:30:00Z" }), [
    receipt({ state: "acked", seq: -3, ackNote: "" }),
    receipt({ recipient: "C", state: "superseded" }),
  ])
  const fixedScan = scanBoards(fixed)
  assert.deepEqual(blocking(fixedScan), [])
  const [session] = fixedScan.sessions
  const [only] = session?.messages ?? []
  assert.ok(session !== undefined && only !== undefined)
  assert.equal(only.createdAt, "2026-10-01T12:00:00.000Z")
  assert.equal(only.expiresAt, "2026-10-01T12:30:00.000Z")
  const { body: _body, ...meta } = message({ recipients: ["B", "C"], timestamp: "2026-10-01T14:00:00+02:00", expiresAt: "2026-10-01T12:30:00Z" })
  assert.deepEqual(JSON.parse(only.sourceMeta), meta)
  const [acked, lapsed] = session.receipts
  assert.ok(acked !== undefined && lapsed !== undefined)
  assert.equal(acked.seq, -3)
  assert.equal(acked.ackNote, "")
  assert.equal(acked.ackedAt, null)
  assert.equal(lapsed.seq, null)
  assert.equal(lapsed.supersededAt, null)
  assert.equal(lapsed.supersededBy, null)
})

test("unsupported or unsafe input blocks with its path and reason; nothing is guessed", async() => {
  const boards = await home()
  await legacy(boards, "s", message(), [receipt()])
  const cases: [string, string, string][] = [
    ["s/messages/20261001/ttt-20261001-120000-0000000b.json", JSON.stringify(message({ messageId: "ttt-20261001-120000-0000000b", timestamp: "2026-10-01 12:00" })), "timestamp \"2026-10-01 12:00\" is not an absolute ISO timestamp"],
    ["s/messages/20261001/ttt-20261001-120000-0000000c.json", JSON.stringify(message({ messageId: "ttt-20261001-120000-0000000c", extra: 1 })), "unknown fields extra"],
    ["s/messages/20261001/ttt-20261001-120000-0000000d.json", JSON.stringify(message({ messageId: "ttt-20261001-120000-0000000d", boardVersion: 8 })), "unsupported boardVersion"],
    ["s/messages/20261001/ttt-20261001-120000-0000000e.json", "{\"broken\"", "Expected ':'"],
    ["s/messages/20261001/ttt-20261001-120000-0000000f.json", JSON.stringify(message({ messageId: "ttt-20261001-120000-0000000f", body: "\ud800" })), "body contains a lone surrogate"],
    ["s/mailboxes/B/ttt-20261001-120000-00000010.json", JSON.stringify(receipt({ messageId: "ttt-20261001-120000-00000010", seq: 1.5 })), "seq must be a safe integer"],
    ["s/state/schema.json", JSON.stringify({ version: 8 }), "board schema 8 is newer than v7 or invalid"],
    ["s/notes.txt", "x", "unknown v0.2.0 file; the schema has no place for it"],
    ["stray.json", "{}", "file outside a session directory"],
  ]
  for (const [path, content] of cases) {
    await mkdir(join(boards, path, ".."), { recursive: true })
    await writeFile(join(boards, path), content)
  }
  const badUtf8 = "s/messages/20261001/ttt-20261001-120000-00000011.json"
  await writeFile(join(boards, badUtf8), Buffer.concat([Buffer.from("{\"body\":\""), Buffer.from([0xff]), Buffer.from("\"}")]))
  await symlink(join(boards, "s", "messages"), join(boards, "s", "linked"))
  const before = await digests(boards)
  const reasons = blocking(scanBoards(boards))
  assert.deepEqual(await digests(boards), before)
  const expected = [...cases.map(([path, , reason]) => `${path}: ${reason}`), `${badUtf8}: The encoded data was not valid`, "s/linked: symbolic link or special file; not followed"]
  for (const reason of expected) assert.ok(reasons.some((item) => item.startsWith(reason)), `${reason}\n${reasons.join("\n")}`)
  assert.equal(reasons.length, expected.length)
})

test("orphan receipts and duplicated message IDs follow DEC-114 and never merge history", async() => {
  const boards = await home()
  await legacy(boards, "a", message(), [receipt()])
  await legacy(boards, "b", message(), [receipt()])
  const orphanDir = join(boards, "a", "mailboxes", "C")
  await mkdir(orphanDir)
  await writeFile(join(orphanDir, "ttt-20261001-120000-000000ff.json"), JSON.stringify(receipt({ messageId: "ttt-20261001-120000-000000ff", recipient: "C", state: "acked" })))
  await writeFile(join(orphanDir, "ttt-20261001-120000-000000fe.json"), JSON.stringify(receipt({ messageId: "ttt-20261001-120000-000000fe", recipient: "C" })))
  const scan = scanBoards(boards)
  const reason = (path: string): string | undefined => scan.entries.find((entry) => entry.path === path)?.reason
  assert.equal(reason("a/mailboxes/C/ttt-20261001-120000-000000ff.json"), "orphan acked receipt; its message was pruned")
  assert.equal(reason("a/mailboxes/C/ttt-20261001-120000-000000fe.json"), "orphan unread receipt; its message is missing, dropped (DEC-114)")
  assert.deepEqual(blocking(scan), [
    "a/messages/20261001/ttt-20261001-120000-0000000a.json: message ID also exists in another session",
    "b/messages/20261001/ttt-20261001-120000-0000000a.json: message ID also exists in another session",
  ])
  assert.deepEqual(scan.sessions.map((session) => session.receipts.length), [1, 1])
})

test("DEC-120 names: capitalized, reserved, suffixed by activity and deterministic", async() => {
  const boards = await home()
  const at = (minute: number): string => `2026-10-01T12:0${String(minute)}:00.000Z`
  const id = (n: number): string => `ttt-20261001-120000-0000000${String(n)}`
  await legacy(boards, "demo", message({ messageId: id(1), threadId: id(1), from: "MIKE", recipients: ["lead"], timestamp: at(1) }), [receipt({ messageId: id(1), recipient: "lead", enqueuedAt: at(1) })])
  await legacy(boards, "demo", message({ messageId: id(2), threadId: id(2), from: "mike", recipients: ["MIKE-1"], timestamp: at(2) }), [receipt({ messageId: id(2), recipient: "MIKE-1", enqueuedAt: at(2) })])
  await legacy(boards, "DEMO", message({ messageId: id(3), threadId: id(3), from: "ttt", recipients: ["TTT"], timestamp: at(3) }), [receipt({ messageId: id(3), recipient: "TTT", enqueuedAt: at(3) })])
  for (const empty of ["EMPTY", "empty", "EMPTY-1"]) await mkdir(join(boards, "demo", "mailboxes", empty), { recursive: true })
  for (const room of ["ROOM", "room", "ROOM-1"]) await mkdir(join(boards, room))

  const plan = planImport(scanBoards(boards))
  assert.deepEqual(plan.blocking, [])
  const map = (items: { source: string; target: string }[]): Record<string, string> =>
    Object.fromEntries(items.map((item) => [item.source, item.target]))
  assert.deepEqual(map(plan.sessions), { demo: "Demo", DEMO: "Demo-1", ROOM: "Room", "ROOM-1": "Room-1", room: "Room-2" })
  assert.deepEqual(map(plan.teammates.find((item) => item.session === "demo")?.teammates ?? []), {
    MIKE: "Mike", lead: "Lead", mike: "Mike-2", "MIKE-1": "Mike-1", EMPTY: "Empty", "EMPTY-1": "Empty-1", empty: "Empty-2",
  })
  assert.deepEqual(map(plan.teammates.find((item) => item.session === "DEMO")?.teammates ?? []), { TTT: "Ttt", ttt: "Ttt-1" })
  assert.deepEqual(planImport(scanBoards(boards)), plan)
  const before = await digests(boards)
  const projections: unknown[] = []
  for (const name of ["first.sqlite", "second.sqlite"]) {
    const databasePath = join(dirname(boards), name)
    const imported = importBoards({ boardsRoot: boards, databasePath, now: IMPORT_TIME })
    assert.deepEqual(map(imported.mapping.sessions), map(plan.sessions))
    assert.equal(new Set(imported.mapping.sessions.map((item) => item.id)).size, plan.sessions.length)
    assert.equal(new Set(imported.mapping.teammates.map((item) => item.id)).size, imported.mapping.teammates.length)
    const db = openReader(databasePath)
    try {
      projections.push(db.read((tx) => ({
        sessions: tx.all("select name,name_key from sessions order by name_key"),
        teammates: tx.all("select s.name as session,t.name,t.name_key from teammates t join sessions s on s.id=t.session_id order by s.name_key,t.name_key"),
        messages: tx.all("select m.id,s.name as session,t.name as sender,m.body from messages m join teammates t on t.id=m.sender_id join sessions s on s.id=t.session_id order by m.store_seq"),
        receipts: tx.all("select r.message_id,s.name as session,t.name as recipient,r.state,r.mailbox_seq from receipts r join teammates t on t.id=r.recipient_id join sessions s on s.id=t.session_id order by r.message_id,t.name_key"),
      })))
      assert.equal(db.read((tx) => tx.get<{ n: number }>("select count(*) as n from sessions"))?.n, plan.sessions.length)
    } finally { db.close() }
  }
  assert.deepEqual(projections[0], projections[1], "separate imports preserve the same distinct histories and labels")
  assert.deepEqual(await digests(boards), before)
})

const IMPORT_TIME = "2026-10-24T00:00:00.000Z"

test("atomic import publishes source fields, identity mapping and ledger with zero newer writes", async() => {
  const boards = await home()
  const pruned = "ttt-20260901-000000-deadbeef"
  await legacy(boards, "work", message({ threadId: pruned, inReplyTo: "raw absent parent", body: "\n historical 🌘 text \n", recipients: ["B", "C"],
    timestamp: "2026-10-01T14:00:00+02:00" }), [receipt({ state: "acked", seq: -3, ackNote: "", readBy: { session: "original", window: "actor" } })])
  const before = await digests(boards)
  const path = join(dirname(boards), "ttt.sqlite")
  const report = importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME })
  assert.deepEqual(await digests(boards), before)
  assert.deepEqual(report.counts, { sessions: 1, teammates: 3, threads: 1, messages: 1, recipients: 2, receipts: 1 })
  assert.deepEqual(report.missingReceipts, [{ session: "work", messageId: ID, recipient: "C" }])
  const db = openReader(path)
  try {
    db.read((tx) => {
      assert.equal(tx.get<{ n: number }>("select write_count as n from store_meta")?.n, 0)
      const row = tx.get<{ source_digest: string; source_manifest: string; identity_mapping: string; report: string }>("select * from import_ledger")
      assert.ok(row)
      assert.equal(createHash("sha256").update(row.source_manifest).digest("hex"), row.source_digest)
      assert.equal(row.source_digest, report.sourceDigest)
      assert.deepEqual(JSON.parse(row.identity_mapping), report.mapping)
      assert.deepEqual(JSON.parse(row.report), report)
      const body = "\n historical 🌘 text \n"
      const stored = tx.get<{ body: string; body_bytes: number; body_sha256: string; in_reply_to: string; source_meta: string }>("select * from messages")
      assert.ok(stored)
      assert.equal(stored.body, body)
      assert.equal(stored.body_bytes, Buffer.byteLength(body))
      assert.equal(stored.body_sha256, createHash("sha256").update(body).digest("hex"))
      assert.equal(stored.in_reply_to, "raw absent parent")
      assert.equal((JSON.parse(stored.source_meta) as { timestamp: string }).timestamp, "2026-10-01T14:00:00+02:00")
      assert.deepEqual(tx.get("select creator_session_id,subject from threads"), { creator_session_id: null, subject: null })
      assert.deepEqual(tx.get("select mailbox_seq,acked_at,read_at,read_by_session,read_by_window,ack_note from receipts"),
        { mailbox_seq: -3, acked_at: null, read_at: null, read_by_session: "original", read_by_window: "actor", ack_note: "" })
      assert.ok(tx.all<{ next_seq: number }>("select next_seq from mailbox_sequences").every((item) => item.next_seq === 1))
      assert.deepEqual(tx.all("pragma foreign_key_check"), [])
    })
  } finally { db.close() }
  const original = await readFile(path)
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME }), /already exists/)
  assert.deepEqual(await readFile(path), original)
})

test("import guards reject corrupt source, unsafe next sequence and pre-existing sidecars before destination creation", async() => {
  for (const variant of ["source", "sequence", "sidecar"] as const) {
    const boards = await home()
    await legacy(boards, "work", message(), [receipt({ seq: variant === "sequence" ? Number.MAX_SAFE_INTEGER : 4 })])
    const path = join(dirname(boards), "ttt.sqlite")
    if (variant === "source") await writeFile(join(boards, "work", "messages", "20261001", `${ID}.json`), "{bad")
    if (variant === "sidecar") await writeFile(`${path}-wal`, "unrelated retained WAL")
    const before = await digests(dirname(boards))
    assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME }))
    assert.deepEqual(await digests(dirname(boards)), before)
  }
})

test("destination parent alias cannot place the imported database inside source boards", async() => {
  const boards = await home()
  await legacy(boards, "work", message(), [receipt()])
  const alias = join(dirname(boards), "alias")
  await symlink(join(boards, "work"), alias)
  const before = await digests(dirname(boards))
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: join(alias, "ttt.sqlite"), now: IMPORT_TIME }), /outside source boards/)
  assert.deepEqual(await digests(dirname(boards)), before)
})

for (const cut of ["message", "ledger", "metadata"] as const) test(`import failure at ${cut} leaves no committed schema and preserves source`, async(t) => {
  const boards = await home()
  await legacy(boards, "work", message(), [receipt()])
  const path = join(dirname(boards), "ttt.sqlite")
  const before = await digests(boards)
  const table = cut === "message" ? "messages" : cut === "ledger" ? "import_ledger" : "store_meta"
  // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
  const prepare = DatabaseSync.prototype.prepare
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, statement: string) {
    if (statement.startsWith(`insert into "${table}"`)) throw new Error("injected import failure")
    return prepare.call(this, statement)
  })
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME }),
    (error: unknown) => error instanceof ImportStoreError && !error.committed)
  mock.mock.restore()
  assert.deepEqual(await digests(boards), before)
  assert.deepEqual(await readdir(dirname(boards)), ["boards"])
  importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME })
  openReader(path).close()
})

test("post-commit close failure reports committed import and retains every imported row", async(t) => {
  const boards = await home()
  await legacy(boards, "work", message(), [receipt({ seq: 7 })])
  const path = join(dirname(boards), "ttt.sqlite")
  // eslint-disable-next-line @typescript-eslint/unbound-method -- original is rebound below
  const close = DatabaseSync.prototype.close
  let injected = false
  const mock = t.mock.method(DatabaseSync.prototype, "close", function(this: DatabaseSync) {
    close.call(this)
    if (!injected) { injected = true; throw new Error("injected close after commit") }
  })
  assert.throws(() => importBoards({ boardsRoot: boards, databasePath: path, now: IMPORT_TIME }),
    (error: unknown) => error instanceof ImportStoreError && error.committed)
  mock.mock.restore()
  const db = openWriter(path)
  try {
    db.read((tx) => {
      assert.equal(tx.get<{ n: number }>("select count(*) as n from messages")?.n, 1)
      assert.equal(tx.get<{ n: number }>("select count(*) as n from import_ledger")?.n, 1)
      assert.equal(tx.get<{ n: number }>("select write_count as n from store_meta")?.n, 0)
      assert.equal(tx.get<{ next_seq: number }>("select next_seq from mailbox_sequences where next_seq > 1")?.next_seq, 8)
    })
  } finally { db.close() }
})

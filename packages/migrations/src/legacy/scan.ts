import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"

import { MessageKind, MessagePriority, NAME_RE, ReceiptState, canonicalJson } from "@ttt/board"

/** The newest v0.2.0 JSON board format the scan accepts. */
const BOARD_VERSION = 7

/** Who performed a v0.2.0 read, ack or cancel: the detected window and session. */
interface Actor {
  window: string
  session: string
}

/** What the importer does with one source file (DEC-114/DEC-115). */
export const SourceOutcome = {
  Imported: "imported",
  Derived: "derived",
  Transient: "transient",
  Excluded: "excluded",
  Blocking: "blocking",
} as const
export type SourceOutcome = (typeof SourceOutcome)[keyof typeof SourceOutcome]

/** One file or directory under the boards root. `path` is relative to that root. */
export interface SourceEntry {
  path: string
  /** SHA-256 of the exact file bytes; null for a directory or a link that is never read. */
  sha256: string | null
  kind: string
  outcome: SourceOutcome
  reason: string
}

/** A v0.2.0 message with query values normalized and every original field kept in `sourceMeta`. */
export interface LegacyMessage {
  session: string
  messageId: string
  /** Raw thread root ID. The root message may have been pruned. */
  threadId: string
  kind: MessageKind
  priority: MessagePriority
  from: string
  recipients: string[]
  replyExpected: boolean
  /** Raw parent ID. The parent may have been pruned. */
  inReplyTo: string | null
  replaceKey: string | null
  subject: string | null
  /** Canonical UTC millisecond form of the source `timestamp`. */
  createdAt: string
  expiresAt: string | null
  body: string
  /** Canonical JSON of the original message object without `body` (`messages.source_meta`). */
  sourceMeta: string
}

/** A v0.2.0 receipt. Absent source facts stay null; nothing is invented to satisfy new-write rules. */
interface LegacyReceipt {
  session: string
  messageId: string
  recipient: string
  state: ReceiptState
  /** Source mailbox sequence: any safe integer, or null when the receipt predates sequences. */
  seq: number | null
  enqueuedAt: string
  notifiedAt: string | null
  readAt: string | null
  ackedAt: string | null
  cancelledAt: string | null
  supersededAt: string | null
  ackNote: string | null
  /** Raw replacement ID. The replacing message may have been pruned. */
  supersededBy: string | null
  readBy: Actor | null
  ackedBy: Actor | null
  cancelledBy: Actor | null
  /** Original receipt file text (`receipts.source_record`). */
  sourceRecord: string
}

export interface LegacySession {
  name: string
  /** Mailbox directory names, including empty mailboxes. */
  mailboxes: string[]
  messages: LegacyMessage[]
  receipts: LegacyReceipt[]
}

export interface LegacyScan {
  sessions: LegacySession[]
  entries: SourceEntry[]
}

class SourceError extends Error {}

function fail(reason: string): never {
  throw new SourceError(reason)
}

const MESSAGE_ID = /^ttt-\d{8}-\d{6}-[0-9a-f]{8}$/
const MESSAGE_FILE = /^messages\/\d{8}\/(ttt-\d{8}-\d{6}-[0-9a-f]{8})\.json$/
const RECEIPT_FILE = /^mailboxes\/([A-Za-z0-9_-]+)\/(ttt-\d{8}-\d{6}-[0-9a-f]{8})\.json$/
// Legacy files hold `toISOString()` text. Accept other explicit-zone ISO spellings, never local time.
const ABSOLUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/
const TERMINAL: ReadonlySet<string> = new Set([ReceiptState.Acked, ReceiptState.Superseded, ReceiptState.Cancelled])
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const MESSAGE_FIELDS = [
  "boardVersion", "messageId", "threadId", "kind", "timestamp", "from", "recipients", "inReplyTo",
  "replyExpected", "priority", "replaceKey", "subject", "expiresAt", "body",
] as const
const RECEIPT_FIELDS = [
  "receiptVersion", "messageId", "recipient", "enqueuedAt", "state", "seq", "notifiedAt", "readAt",
  "ackedAt", "ackNote", "supersededAt", "supersededBy", "cancelledAt", "cancelledBy", "readBy", "ackedBy",
] as const

/** Derived or transient v0.2.0 state. The DB derives or drops it; none of it is message history. */
const STATE_FILES: readonly (readonly [RegExp, string, SourceOutcome, string])[] = [
  [/^state\/schema\.json$/, "schema-ledger", SourceOutcome.Derived, "v0.2.0 schema ledger; the DB schema version replaces it"],
  [/^state\/[A-Za-z0-9_-]+\.seq\.json$/, "seq-counter", SourceOutcome.Derived, "next mailbox sequence; derived from imported receipts"],
  [/^state\/[A-Za-z0-9_-]+\.unread\.json$/, "unread-counter", SourceOutcome.Derived, "unread count; derived from imported receipts"],
  [/^state\/[A-Za-z0-9_-]+\.notification\.json$/, "notification-marker", SourceOutcome.Transient, "pending batched notice; derived from unread mail"],
  [/^state\/[A-Za-z0-9_-]+\.waiting\.json$/, "presence", SourceOutcome.Transient, "live waiter presence; not durable"],
  [/^state\/[A-Za-z0-9_-]+\.wait\.json$/, "wait-streak", SourceOutcome.Transient, "empty-wait ramp; the next wait starts at the base timeout"],
  [/^state\/panes\.json$/, "pane-registry", SourceOutcome.Transient, "v6 pane registry; v0.2.0 already ignores it"],
  [/^threads\/[^/]+\.json$/, "thread-index", SourceOutcome.Derived, "thread index; derived from imported thread IDs"],
]

function object(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("not a JSON object")
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) fail(`unknown fields ${unknown.join(", ")}`)
  return value as Record<string, unknown>
}

function text(value: unknown, key: string): string {
  if (typeof value !== "string") fail(`${key} must be text`)
  // JSON escapes can still encode a lone surrogate after fatal UTF-8 decoding.
  if (!value.isWellFormed()) fail(`${key} contains a lone surrogate`)
  return value
}

function optional<T>(value: unknown, decode: (item: unknown, key: string) => T, key: string): T | null {
  return value === undefined ? null : decode(value, key)
}

function name(value: unknown, key: string): string {
  const result = text(value, key)
  if (!NAME_RE.test(result)) fail(`${key} ${JSON.stringify(result)} is not a valid name`)
  return result
}

function choice<T extends string>(value: unknown, options: readonly T[], key: string): T {
  const found = options.find((option) => option === value)
  if (found === undefined) fail(`unsupported ${key}`)
  return found
}

/** Canonical UTC millisecond text. The CHECKed `Stamp` columns also need a four-digit year. */
function stamp(value: unknown, key: string): string {
  const source = text(value, key)
  const time = ABSOLUTE.test(source) ? Date.parse(source) : Number.NaN
  if (Number.isNaN(time)) fail(`${key} ${JSON.stringify(source)} is not an absolute ISO timestamp`)
  const result = new Date(time).toISOString()
  if (!/^\d{4}-/.test(result)) fail(`${key} ${JSON.stringify(source)} is outside years 0000-9999`)
  return result
}

function actor(value: unknown, key: string): Actor {
  const parsed = object(value, ["window", "session"])
  return { window: text(parsed["window"], `${key}.window`), session: text(parsed["session"], `${key}.session`) }
}

function parseMessage(raw: string, session: string, id: string): LegacyMessage {
  const value = object(JSON.parse(raw), MESSAGE_FIELDS)
  const version = value["boardVersion"]
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || version > BOARD_VERSION) {
    fail("unsupported boardVersion")
  }
  if (value["messageId"] !== id) fail("messageId differs from its file name")
  const threadId = text(value["threadId"], "threadId")
  if (!MESSAGE_ID.test(threadId)) fail("threadId is not a message ID")
  const recipients = value["recipients"]
  if (!Array.isArray(recipients) || recipients.length === 0) fail("recipients must be a nonempty list")
  const audience = recipients.map((item: unknown) => name(item, "recipient"))
  if (new Set(audience).size !== audience.length) fail("duplicate recipient")
  const replyExpected = value["replyExpected"]
  if (typeof replyExpected !== "boolean") fail("replyExpected must be a boolean")
  const replaceKey = optional(value["replaceKey"], text, "replaceKey")
  if (replaceKey === "") fail("empty replaceKey")
  return {
    session,
    messageId: id,
    threadId,
    kind: choice(value["kind"], Object.values(MessageKind), "kind"),
    priority: choice(value["priority"], Object.values(MessagePriority), "priority"),
    from: name(value["from"], "from"),
    recipients: audience,
    replyExpected,
    inReplyTo: optional(value["inReplyTo"], text, "inReplyTo"),
    replaceKey,
    subject: optional(value["subject"], text, "subject"),
    createdAt: stamp(value["timestamp"], "timestamp"),
    expiresAt: optional(value["expiresAt"], stamp, "expiresAt"),
    body: text(value["body"], "body"),
    sourceMeta: canonicalJson(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "body"))),
  }
}

function parseReceipt(raw: string, session: string, recipient: string, id: string): LegacyReceipt {
  const value = object(JSON.parse(raw), RECEIPT_FIELDS)
  if (value["receiptVersion"] !== 1) fail("unsupported receiptVersion")
  if (value["messageId"] !== id || value["recipient"] !== recipient) fail("receipt differs from its path")
  const rawSeq = value["seq"]
  let seq: number | null = null
  if (rawSeq !== undefined) {
    if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq)) fail("seq must be a safe integer")
    seq = rawSeq
  }
  return {
    session,
    messageId: id,
    recipient,
    state: choice(value["state"], Object.values(ReceiptState), "state"),
    seq,
    enqueuedAt: stamp(value["enqueuedAt"], "enqueuedAt"),
    notifiedAt: optional(value["notifiedAt"], stamp, "notifiedAt"),
    readAt: optional(value["readAt"], stamp, "readAt"),
    ackedAt: optional(value["ackedAt"], stamp, "ackedAt"),
    cancelledAt: optional(value["cancelledAt"], stamp, "cancelledAt"),
    supersededAt: optional(value["supersededAt"], stamp, "supersededAt"),
    ackNote: optional(value["ackNote"], text, "ackNote"),
    supersededBy: optional(value["supersededBy"], text, "supersededBy"),
    readBy: optional(value["readBy"], actor, "readBy"),
    ackedBy: optional(value["ackedBy"], actor, "ackedBy"),
    cancelledBy: optional(value["cancelledBy"], actor, "cancelledBy"),
    sourceRecord: raw,
  }
}

interface Found {
  path: string
  kind: "file" | "directory" | "other"
}

/** Lists a tree without following links. A link is reported as `other` and never read. */
function walk(root: string, base: string): Found[] {
  const found: Found[] = []
  for (const entry of readdirSync(join(root, base), { withFileTypes: true })) {
    const path = base === "" ? entry.name : `${base}/${entry.name}`
    if (entry.isDirectory()) {
      found.push({ path, kind: "directory" }, ...walk(root, path))
    } else {
      found.push({ path, kind: entry.isFile() ? "file" : "other" })
    }
  }
  return found
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Reads `TTT_HOME/boards` without changing it and classifies every file. Each file is read once:
 * its digest and parsed content come from the same bytes. A receipt whose message is gone is excluded
 * with a report (DEC-114). Raw thread, parent and replacement IDs stay as written, even when pruned.
 */
export function scanBoards(boardsRoot: string): LegacyScan {
  if (!lstatSync(boardsRoot).isDirectory()) throw new Error(`${boardsRoot} is not a boards directory`)
  const entries: SourceEntry[] = []
  const sessions: LegacySession[] = []
  const messageEntries = new Map<LegacyMessage, SourceEntry>()
  const receiptEntries = new Map<LegacyReceipt, SourceEntry>()
  const block = (path: string, kind: string, reason: string): void => {
    entries.push({ path, sha256: null, kind, outcome: SourceOutcome.Blocking, reason })
  }

  for (const top of readdirSync(boardsRoot, { withFileTypes: true })) {
    if (!top.isDirectory()) {
      block(top.name, "unknown", top.isFile() ? "file outside a session directory" : "not a regular file or directory")
      continue
    }
    const session: LegacySession = { name: top.name, mailboxes: [], messages: [], receipts: [] }
    sessions.push(session)
    if (!NAME_RE.test(session.name)) block(session.name, "session", "invalid session name")
    for (const item of walk(join(boardsRoot, session.name), "")) {
      const path = `${session.name}/${item.path}`
      if (item.kind === "other") {
        block(path, "unknown", "symbolic link or special file; not followed")
        continue
      }
      if (item.kind === "directory") {
        const mailbox = /^mailboxes\/([^/]+)$/.exec(item.path)?.[1]
        if (mailbox === undefined) continue
        if (NAME_RE.test(mailbox)) session.mailboxes.push(mailbox)
        else block(path, "mailbox", "invalid mailbox name")
        continue
      }
      const bytes = readFileSync(join(boardsRoot, path))
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      const add = (kind: string, outcome: SourceOutcome, reason: string): SourceEntry => {
        const entry = { path, sha256, kind, outcome, reason }
        entries.push(entry)
        return entry
      }
      if (basename(item.path).includes(".tmp.")) {
        add("temp-file", SourceOutcome.Transient, "v0.2.0 atomic-write leftover")
        continue
      }
      if (item.path.startsWith("locks/")) {
        add("lock", SourceOutcome.Transient, "v0.2.0 directory lock")
        continue
      }
      const message = MESSAGE_FILE.exec(item.path)
      const receipt = RECEIPT_FILE.exec(item.path)
      const state = STATE_FILES.find(([pattern]) => pattern.test(item.path))
      try {
        const raw = UTF8.decode(bytes)
        if (message?.[1] !== undefined) {
          const parsed = parseMessage(raw, session.name, message[1])
          session.messages.push(parsed)
          messageEntries.set(parsed, add("message", SourceOutcome.Imported, "message row"))
        } else if (receipt?.[1] !== undefined && receipt[2] !== undefined) {
          const parsed = parseReceipt(raw, session.name, receipt[1], receipt[2])
          session.receipts.push(parsed)
          receiptEntries.set(parsed, add("receipt", SourceOutcome.Imported, "receipt row"))
        } else if (state !== undefined) {
          if (state[1] === "schema-ledger") {
            const version = object(JSON.parse(raw), ["version"])["version"]
            if (typeof version !== "number" || !Number.isSafeInteger(version) || version > BOARD_VERSION) {
              fail(`board schema ${JSON.stringify(version)} is newer than v${String(BOARD_VERSION)} or invalid`)
            }
          }
          add(state[1], state[2], state[3])
        } else {
          add("unknown", SourceOutcome.Blocking, "unknown v0.2.0 file; the schema has no place for it")
        }
      } catch(error) {
        if (!(error instanceof SourceError || error instanceof SyntaxError || error instanceof TypeError)) throw error
        add("invalid", SourceOutcome.Blocking, error.message)
      }
    }
  }

  const owners = new Map<string, LegacyMessage>()
  for (const session of sessions) {
    for (const message of session.messages) {
      const first = owners.get(message.messageId)
      if (first === undefined) {
        owners.set(message.messageId, message)
        continue
      }
      // A stable message ID must have one origin. Choosing between copies would guess history.
      for (const copy of [first, message]) {
        const entry = messageEntries.get(copy)
        if (entry !== undefined) Object.assign(entry, { outcome: SourceOutcome.Blocking, reason: "message ID also exists in another session" })
      }
    }
    const byId = new Map(session.messages.map((message) => [message.messageId, message]))
    session.receipts = session.receipts.filter((receipt) => {
      const entry = receiptEntries.get(receipt)
      const message = byId.get(receipt.messageId)
      if (entry === undefined) return false
      if (message === undefined) {
        entry.outcome = SourceOutcome.Excluded
        entry.reason = TERMINAL.has(receipt.state)
          ? `orphan ${receipt.state} receipt; its message was pruned`
          : `orphan ${receipt.state} receipt; its message is missing, dropped (DEC-114)`
        return false
      }
      if (!message.recipients.includes(receipt.recipient)) {
        entry.outcome = SourceOutcome.Blocking
        entry.reason = "receipt recipient is not in the message audience"
      }
      return true
    })
    session.mailboxes.sort(compare)
    session.messages.sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.messageId, b.messageId))
    session.receipts.sort((a, b) => compare(a.messageId, b.messageId) || compare(a.recipient, b.recipient))
  }
  return {
    sessions: sessions.sort((a, b) => compare(a.name, b.name)),
    entries: entries.sort((a, b) => compare(a.path, b.path)),
  }
}

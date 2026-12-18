import { randomUUID } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { canonicalJson } from "@ttt/core"
import { createImportedStore, rebuildImportedStore } from "./database.ts"
import type { ImportSeed } from "./database.ts"
import { digestOf, sourceManifest } from "./legacy/digest.ts"
import { planImport } from "./legacy/plan.ts"
import type { NameAssignment } from "./legacy/plan.ts"
import { scanBoards } from "./legacy/scan.ts"
import type { LegacyMessage, LegacyScan, SourceEntry } from "./legacy/scan.ts"

type IdentityMapping = {
  sessions: (NameAssignment & { id: string })[]
  teammates: (NameAssignment & { session: string; sessionId: string; id: string })[]
}

export type ImportReport = {
  importedAt: string
  sourceDigest: string
  mapping: IdentityMapping
  counts: { sessions: number; teammates: number; threads: number; messages: number; recipients: number; receipts: number }
  files: SourceEntry[]
  missingReceipts: { session: string; messageId: string; recipient: string }[]
}

/** Offline import of one selected boards tree. All parsing and mapping finishes before destination I/O. */
export function importBoards(options: { boardsRoot: string; databasePath: string; now: string; force?: boolean }): ImportReport {
  const sourceRoot = realpathSync(options.boardsRoot)
  const selected = resolve(options.databasePath)
  const destination = join(realpathSync(dirname(selected)), basename(selected))
  const within = relative(sourceRoot, destination)
  if (within === "" || within !== ".." && !within.startsWith(`..${sep}`)) throw new Error("import destination must be outside source boards")
  const time = new Date(options.now)
  if (!/^\d{4}-/.test(options.now) || Number.isNaN(time.getTime()) || time.toISOString() !== options.now) throw new Error("import time must be a canonical UTC timestamp")
  const replacing = lstatSync(destination, { throwIfNoEntry: false }) !== undefined
  if (replacing && options.force !== true) throw new Error(`import destination already exists: ${destination}`)
  const scan = scanBoards(options.boardsRoot)
  const plan = planImport(scan)
  if (plan.blocking.length > 0) throw new Error(`import blocked:\n${plan.blocking.join("\n")}`)

  const mapping: IdentityMapping = { sessions: [], teammates: [] }
  const sessionIds = new Map<string, string>()
  const teammateIds = new Map<string, Map<string, string>>()
  for (const assignment of plan.sessions) {
    const id = randomUUID()
    sessionIds.set(assignment.source, id)
    mapping.sessions.push({ ...assignment, id })
    const identities = new Map<string, string>()
    teammateIds.set(assignment.source, identities)
    const members = plan.teammates.find((item) => item.session === assignment.source)
    if (members === undefined) throw new Error("source session lacks a name plan")
    for (const member of members.teammates) {
      const teammateId = randomUUID()
      identities.set(member.source, teammateId)
      mapping.teammates.push({ ...member, session: assignment.source, sessionId: id, id: teammateId })
    }
  }
  const teammate = (session: string, name: string): string => {
    const id = teammateIds.get(session)?.get(name)
    if (id === undefined) throw new Error(`source identity is not mapped: ${session}/${name}`)
    return id
  }
  const manifest = sourceManifest(scan)
  const sourceDigest = digestOf(manifest)
  const messages = scan.sessions.flatMap((session) => session.messages).sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.messageId, b.messageId))
  const seed: ImportSeed = {
    sessions: mapping.sessions.map(({ id, target }) => ({ id, name: target, nameKey: target.toLowerCase(), createdAt: options.now })),
    teammates: mapping.teammates.map(({ id, sessionId, target }) => ({ id, sessionId, name: target, nameKey: target.toLowerCase(), origin: "imported", createdAt: options.now })),
    threads: importedThreads(messages, sessionIds, teammate),
    messages: messages.map((message) => ({ id: message.messageId, threadId: message.threadId, senderId: teammate(message.session, message.from),
      createdAt: message.createdAt, kind: message.kind, priority: message.priority, replyExpected: message.replyExpected,
      inReplyTo: message.inReplyTo, subject: message.subject, replaceKey: message.replaceKey, expiresAt: message.expiresAt,
      body: message.body, sourceMeta: message.sourceMeta })),
    recipients: messages.flatMap((message) => message.recipients.map((recipient, position) => ({ messageId: message.messageId, position, teammateId: teammate(message.session, recipient) }))),
    receipts: scan.sessions.flatMap((session) => session.receipts.map((receipt) => ({ messageId: receipt.messageId, recipientId: teammate(session.name, receipt.recipient),
      state: receipt.state, mailboxSeq: receipt.seq, enqueuedAt: receipt.enqueuedAt, notifiedAt: receipt.notifiedAt,
      readAt: receipt.readAt, ackedAt: receipt.ackedAt, cancelledAt: receipt.cancelledAt, supersededAt: receipt.supersededAt,
      ackNote: receipt.ackNote, supersededBy: receipt.supersededBy,
      readBySession: receipt.readBy?.session ?? null, readByWindow: receipt.readBy?.window ?? null,
      ackedBySession: receipt.ackedBy?.session ?? null, ackedByWindow: receipt.ackedBy?.window ?? null,
      cancelledBySession: receipt.cancelledBy?.session ?? null, cancelledByWindow: receipt.cancelledBy?.window ?? null,
      sourceRecord: receipt.sourceRecord }))),
    sequences: [],
    ledger: { importedAt: options.now, sourceDigest, sourceManifest: manifest, identityMapping: canonicalJson(mapping), report: "" },
  }
  const next = new Map(mapping.teammates.map(({ id }) => [id, 1]))
  for (const receipt of seed.receipts) {
    if (receipt.mailboxSeq === undefined || receipt.mailboxSeq === null) continue
    if (receipt.mailboxSeq === Number.MAX_SAFE_INTEGER) throw new Error(`imported sequence cannot allocate a successor: ${receipt.messageId}`)
    next.set(receipt.recipientId, Math.max(next.get(receipt.recipientId) ?? 1, receipt.mailboxSeq + 1))
  }
  seed.sequences = [...next].map(([teammateId, nextSeq]) => ({ teammateId, nextSeq }))
  const report: ImportReport = { importedAt: options.now, sourceDigest, mapping,
    counts: { sessions: seed.sessions.length, teammates: seed.teammates.length, threads: seed.threads.length,
      messages: seed.messages.length, recipients: seed.recipients.length, receipts: seed.receipts.length },
    files: scan.entries, missingReceipts: missingReceipts(scan),
  }
  seed.ledger.report = canonicalJson(report)
  // One Board-owned operation per destination state: fresh create, or the guarded in-place force rebuild.
  if (replacing) rebuildImportedStore(destination, seed)
  else createImportedStore(destination, seed)
  return report
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }

/** A pruned root leaves no readable sender, so its thread keeps `rootSenderId` null. */
function importedThreads(messages: LegacyMessage[], sessionIds: Map<string, string>,
  teammate: (session: string, name: string) => string): ImportSeed["threads"] {
  const roots = new Map(messages.map((message) => [message.messageId, message]))
  const threads = new Map<string, LegacyMessage>()
  for (const message of messages) {
    const previous = threads.get(message.threadId)
    if (previous !== undefined && previous.session !== message.session) throw new Error(`thread ID belongs to different source sessions: ${message.threadId}`)
    if (previous === undefined) threads.set(message.threadId, message)
  }
  return [...threads].map(([id, first]) => {
    const root = roots.get(id)
    if (root !== undefined && (root.session !== first.session || root.threadId !== id)) throw new Error(`source root contradicts thread: ${id}`)
    const creator = root === undefined ? null : sessionIds.get(root.session)
    if (creator === undefined) throw new Error(`source thread creator is not mapped: ${id}`)
    return { id, creatorSessionId: creator, subject: root?.subject ?? null, createdAt: root?.createdAt ?? first.createdAt,
      rootSenderId: root === undefined ? null : teammate(root.session, root.from) }
  })
}

function missingReceipts(scan: LegacyScan): ImportReport["missingReceipts"] {
  return scan.sessions.flatMap((session) => {
    const known = new Set(session.receipts.map(({ messageId, recipient }) => `${messageId}/${recipient}`))
    return session.messages.flatMap((message) => message.recipients.filter((recipient) => !known.has(`${message.messageId}/${recipient}`))
      .map((recipient) => ({ session: session.name, messageId: message.messageId, recipient })))
  })
}

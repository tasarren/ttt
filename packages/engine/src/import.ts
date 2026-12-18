import { randomUUID } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { canonicalJson } from "@ttt/core"
import { EngineStore } from "./database.ts"
import type { ImportSeed } from "./database.ts"
import { cleanupLegacy } from "./legacy/cleanup.ts"
import type { CleanupOptions, CleanupOutcome } from "./legacy/cleanup.ts"
import { digestOf, sourceManifest } from "./legacy/digest.ts"
import { planImport } from "./legacy/plan.ts"
import type { ImportPlan, NameAssignment } from "./legacy/plan.ts"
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

/**
 * One legacy JSON boards tree and its one-way move into SQLite: scan, plan, import, then the optional
 * archive and removal of the old sources from the home that holds them.
 */
export class LegacyImporter {
  readonly boardsRoot: string
  readonly home: string

  constructor(boardsRoot: string) {
    this.boardsRoot = boardsRoot
    this.home = dirname(boardsRoot)
  }

  scan(): LegacyScan {
    return scanBoards(this.boardsRoot)
  }

  plan(): ImportPlan {
    return planImport(this.scan())
  }

  /** Offline import of one selected boards tree. All parsing and mapping finishes before destination I/O. */
  import(options: { databasePath: string; now: string; force?: boolean }): ImportReport {
    const sourceRoot = realpathSync(this.boardsRoot)
    const selected = resolve(options.databasePath)
    const destination = join(realpathSync(dirname(selected)), basename(selected))
    const within = relative(sourceRoot, destination)
    if (within === "" || within !== ".." && !within.startsWith(`..${sep}`)) {
      throw new Error("import destination must be outside source boards")
    }
    const time = new Date(options.now)
    if (!/^\d{4}-/.test(options.now) || Number.isNaN(time.getTime()) || time.toISOString() !== options.now) {
      throw new Error("import time must be a canonical UTC timestamp")
    }
    const replacing = lstatSync(destination, { throwIfNoEntry: false }) !== undefined
    if (replacing && options.force !== true) throw new Error(`import destination already exists: ${destination}`)
    const scan = this.scan()
    const plan = planImport(scan)
    if (plan.blocking.length > 0) throw new Error(`import blocked:\n${plan.blocking.join("\n")}`)

    const identities = new IdentityAssignment(plan)
    const manifest = sourceManifest(scan)
    const sourceDigest = digestOf(manifest)
    const seed = importSeed(scan, identities, options.now)
    seed.ledger = { importedAt: options.now, sourceDigest, sourceManifest: manifest,
      identityMapping: canonicalJson(identities.mapping), report: "" }
    const report: ImportReport = {
      importedAt: options.now,
      sourceDigest,
      mapping: identities.mapping,
      counts: {
        sessions: seed.sessions.length,
        teammates: seed.teammates.length,
        threads: seed.threads.length,
        messages: seed.messages.length,
        recipients: seed.recipients.length,
        receipts: seed.receipts.length,
      },
      files: scan.entries,
      missingReceipts: missingReceipts(scan),
    }
    seed.ledger.report = canonicalJson(report)
    // One store operation per destination state: fresh create, or the guarded in-place force rebuild.
    const store = new EngineStore(destination)
    if (replacing) store.rebuildImported(seed)
    else store.createImported(seed)
    return report
  }

  /** Archives and, with consent, removes the legacy sources beside the boards tree. */
  cleanup(options: CleanupOptions): CleanupOutcome {
    return cleanupLegacy(this.home, options)
  }
}

function compare(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Fresh UUIDs for every planned session and teammate, keyed by their source names. */
class IdentityAssignment {
  readonly mapping: IdentityMapping = { sessions: [], teammates: [] }
  readonly sessionIds = new Map<string, string>()
  private readonly teammateIds = new Map<string, Map<string, string>>()

  constructor(plan: ImportPlan) {
    for (const assignment of plan.sessions) {
      const sessionId = randomUUID()
      this.sessionIds.set(assignment.source, sessionId)
      this.mapping.sessions.push({ ...assignment, id: sessionId })
      const members = plan.teammates.find((item) => item.session === assignment.source)
      if (members === undefined) throw new Error("source session lacks a name plan")
      const teammates = new Map<string, string>()
      this.teammateIds.set(assignment.source, teammates)
      for (const member of members.teammates) {
        const teammateId = randomUUID()
        teammates.set(member.source, teammateId)
        this.mapping.teammates.push({ ...member, session: assignment.source, sessionId, id: teammateId })
      }
    }
  }

  teammate(session: string, name: string): string {
    const teammateId = this.teammateIds.get(session)?.get(name)
    if (teammateId === undefined) throw new Error(`source identity is not mapped: ${session}/${name}`)
    return teammateId
  }
}

function byTimeThenId(left: LegacyMessage, right: LegacyMessage): number {
  return compare(left.createdAt, right.createdAt) || compare(left.messageId, right.messageId)
}

/** Store rows for every scanned fact; the caller fills the ledger once the report exists. */
function importSeed(scan: LegacyScan, identities: IdentityAssignment, now: string): ImportSeed {
  const teammate = (session: string, name: string): string => identities.teammate(session, name)
  const messages = scan.sessions.flatMap((session) => session.messages).sort(byTimeThenId)
  const seed: ImportSeed = {
    sessions: identities.mapping.sessions.map(({ id, target }) => ({
      id, name: target, nameKey: target.toLowerCase(), createdAt: now,
    })),
    teammates: identities.mapping.teammates.map(({ id, sessionId, target }) => ({
      id, sessionId, name: target, nameKey: target.toLowerCase(), origin: "imported", createdAt: now,
    })),
    threads: importedThreads(messages, identities.sessionIds, teammate),
    messages: messages.map((message) => ({
      id: message.messageId, threadId: message.threadId, senderId: teammate(message.session, message.from),
      createdAt: message.createdAt, kind: message.kind, priority: message.priority, replyExpected: message.replyExpected,
      inReplyTo: message.inReplyTo, subject: message.subject, replaceKey: message.replaceKey, expiresAt: message.expiresAt,
      body: message.body, sourceMeta: message.sourceMeta,
    })),
    recipients: messages.flatMap((message) => message.recipients.map((recipient, position) => ({
      messageId: message.messageId, position, teammateId: teammate(message.session, recipient),
    }))),
    receipts: scan.sessions.flatMap((session) => session.receipts.map((receipt) => ({
      messageId: receipt.messageId, recipientId: teammate(session.name, receipt.recipient),
      state: receipt.state, mailboxSeq: receipt.seq, enqueuedAt: receipt.enqueuedAt, notifiedAt: receipt.notifiedAt,
      readAt: receipt.readAt, ackedAt: receipt.ackedAt, cancelledAt: receipt.cancelledAt, supersededAt: receipt.supersededAt,
      ackNote: receipt.ackNote, supersededBy: receipt.supersededBy,
      readBySession: receipt.readBy?.session ?? null, readByWindow: receipt.readBy?.window ?? null,
      ackedBySession: receipt.ackedBy?.session ?? null, ackedByWindow: receipt.ackedBy?.window ?? null,
      cancelledBySession: receipt.cancelledBy?.session ?? null, cancelledByWindow: receipt.cancelledBy?.window ?? null,
      sourceRecord: receipt.sourceRecord,
    }))),
    sequences: [],
    ledger: { importedAt: now, sourceDigest: "", sourceManifest: "", identityMapping: "", report: "" },
  }
  const nextSequence = new Map(identities.mapping.teammates.map(({ id }) => [id, 1]))
  for (const receipt of seed.receipts) {
    if (receipt.mailboxSeq === undefined || receipt.mailboxSeq === null) continue
    if (receipt.mailboxSeq === Number.MAX_SAFE_INTEGER) {
      throw new Error(`imported sequence cannot allocate a successor: ${receipt.messageId}`)
    }
    const current = nextSequence.get(receipt.recipientId) ?? 1
    nextSequence.set(receipt.recipientId, Math.max(current, receipt.mailboxSeq + 1))
  }
  seed.sequences = [...nextSequence].map(([teammateId, nextSeq]) => ({ teammateId, nextSeq }))
  return seed
}

/** A pruned root leaves no readable sender, so its thread keeps `rootSenderId` null. */
function importedThreads(messages: LegacyMessage[], sessionIds: Map<string, string>,
  teammate: (session: string, name: string) => string): ImportSeed["threads"] {
  const roots = new Map(messages.map((message) => [message.messageId, message]))
  const threads = new Map<string, LegacyMessage>()
  for (const message of messages) {
    const previous = threads.get(message.threadId)
    if (previous !== undefined && previous.session !== message.session) {
      throw new Error(`thread ID belongs to different source sessions: ${message.threadId}`)
    }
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

import { SourceOutcome } from "./scan.ts"
import type { LegacyScan, LegacySession } from "./scan.ts"

/** One imported name: the exact source spelling and its new display name. */
export interface NameAssignment {
  source: string
  target: string
  reason: string
}

export interface TeammatePlan {
  session: string
  teammates: NameAssignment[]
}

export interface ImportPlan {
  sessions: NameAssignment[]
  teammates: TeammatePlan[]
  /** Source paths with their reason. Any entry blocks the import before a write. */
  blocking: string[]
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function capitalize(name: string): string {
  return name.slice(0, 1).toUpperCase() + name.slice(1).toLowerCase()
}

/**
 * DEC-120: capitalize every name and suffix collisions; never merge histories. Reserve every
 * normalized original key first. Earliest activity keeps the base name; missing activity sorts last,
 * and ties use exact code-unit order. A collision takes the lowest free `-N`, starting at 1.
 * Activity values are canonical UTC stamps, so text order is time order.
 */
function allocate(activity: ReadonlyMap<string, string | null>): NameAssignment[] {
  const reserved = new Set([...activity.keys()].map((name) => name.toLowerCase()))
  const used = new Set<string>()
  const ordered = [...activity].sort(([a, at], [b, bt]) => {
    if (at !== bt) return at === null ? 1 : bt === null ? -1 : compare(at, bt)
    return compare(a, b)
  })
  return ordered.map(([source]) => {
    const base = capitalize(source)
    let target = base
    if (used.has(base.toLowerCase())) {
      let suffix = 1
      while (reserved.has(`${base}-${String(suffix)}`.toLowerCase()) || used.has(`${base}-${String(suffix)}`.toLowerCase())) suffix++
      target = `${base}-${String(suffix)}`
    }
    used.add(target.toLowerCase())
    const reason = target !== base ? "capitalized; collision suffix (DEC-120)" : target !== source ? "capitalized (DEC-120)" : "unchanged"
    return { source, target, reason }
  })
}

function earliest(current: string | null | undefined, at: string | null): string | null {
  if (current === undefined || current === null) return at
  return at !== null && at < current ? at : current
}

/** Every name a session's history uses, with its earliest message or receipt activity. */
function teammateActivity(session: LegacySession): Map<string, string | null> {
  const names = new Map<string, string | null>()
  const touch = (name: string, at: string | null): void => {
    names.set(name, earliest(names.get(name), at))
  }
  for (const mailbox of session.mailboxes) touch(mailbox, null)
  for (const message of session.messages) {
    touch(message.from, message.createdAt)
    for (const recipient of message.recipients) touch(recipient, message.createdAt)
  }
  for (const receipt of session.receipts) touch(receipt.recipient, receipt.enqueuedAt)
  return names
}

/** Plans sessions across the home and teammates within each source session, independently. */
export function planImport(scan: LegacyScan): ImportPlan {
  const blocking = scan.entries
    .filter((entry) => entry.outcome === SourceOutcome.Blocking)
    .map((entry) => `${entry.path}: ${entry.reason}`)
  const sessionActivity = new Map<string, string | null>()
  const teammates: TeammatePlan[] = []
  for (const session of scan.sessions) {
    const activity = teammateActivity(session)
    let first: string | null = null
    for (const at of activity.values()) first = earliest(first, at)
    sessionActivity.set(session.name, first)
    teammates.push({ session: session.name, teammates: allocate(activity) })
  }
  return { sessions: allocate(sessionActivity), teammates, blocking }
}

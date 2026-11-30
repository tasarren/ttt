import { randomBytes } from "node:crypto"

export const MessageKind = {
  Message: "message",
  Reply: "reply",
  Broadcast: "broadcast",
} as const
export type MessageKind = (typeof MessageKind)[keyof typeof MessageKind]

export const MessagePriority = {
  Normal: "normal",
  Urgent: "urgent",
} as const
export type MessagePriority = (typeof MessagePriority)[keyof typeof MessagePriority]

export const ReceiptState = {
  Unread: "unread",
  Read: "read",
  Acked: "acked",
  Superseded: "superseded",
  Cancelled: "cancelled",
} as const
export type ReceiptState = (typeof ReceiptState)[keyof typeof ReceiptState]

/** How many seconds longer each consecutive empty `read --wait` lasts, up to `wait.maxSeconds`. */
export const WAIT_RAMP_STEP_S = 60

/** Window, agent, and session names double as directory names, so keep them to a safe charset. */
export const NAME_RE = /^[A-Za-z0-9_-]+$/
/** A canonical lowercase UUID (any version): store incarnations and request IDs. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function assertName(value: string, label: string): void {
  if (!NAME_RE.test(value)) {
    throw new Error(`${label} may contain only letters, digits, underscores, and dashes: ${JSON.stringify(value)}`)
  }
}

/** `ttt send owner` notifies the human; no session or teammate may take the name (any case). */
export const OWNER = "owner"

/** A name a join, rename or session create gives: `assertName` plus the reserved `owner`. Existing rows keep theirs. */
export function assertNewName(value: string, label: string): void {
  assertName(value, label)
  if (value.toLowerCase() === OWNER) throw new Error(`${label} ${JSON.stringify(value)} is reserved for ttt send owner`)
}

/** `ttt-YYYYMMDD-HHMMSS-hex8`: sortable, and the day shard is recoverable from the id itself. */
export function makeMessageId(date = new Date()): string {
  const compact = date.toISOString().replace(/[-:T]/g, "").slice(0, 14)
  return `ttt-${compact.slice(0, 8)}-${compact.slice(8)}-${randomBytes(4).toString("hex")}`
}


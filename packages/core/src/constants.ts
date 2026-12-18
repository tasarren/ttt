import { randomBytes } from "node:crypto"

import { OperationCode, OperationError } from "./errors.ts"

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

/**
 * Runtime binding: one immutable row per verified live seat, beside the durable teammate. A tmux
 * descriptor is canonical seat JSON; a native harness descriptor is that harness's plain session ID.
 */
export const RuntimeBindingKind = {
  Tmux: "tmux",
  Claude: "claude",
  Codex: "codex",
  OpenCode: "opencode",
  /** Antigravity CLI (`agy`): the conversation ID it exports as `ANTIGRAVITY_CONVERSATION_ID`. */
  Antigravity: "antigravity",
  /** A plain shell's `TTT_CHAT` ID, issued by `ttt join` (DEC-146). */
  Shell: "shell",
} as const
export type RuntimeBindingKind = (typeof RuntimeBindingKind)[keyof typeof RuntimeBindingKind]

/** Harnesses whose own chat session ID can bind a teammate outside tmux. */
export const NATIVE_HARNESSES = [
  RuntimeBindingKind.Claude,
  RuntimeBindingKind.Codex,
  RuntimeBindingKind.OpenCode,
  RuntimeBindingKind.Antigravity,
] as const

/** Every chat binding kind: the harness chats plus a plain shell's `TTT_CHAT` (DEC-146). */
export const CHAT_KINDS = [...NATIVE_HARNESSES, RuntimeBindingKind.Shell] as const
export type ChatKind = (typeof CHAT_KINDS)[number]

export const ThreadState = {
  Open: "open",
  Closed: "closed",
} as const
export type ThreadState = (typeof ThreadState)[keyof typeof ThreadState]

/** Thread list filters; `stale` means an open thread whose latest message is older than the setting. */
export const ThreadFilterState = {
  Open: "open",
  Closed: "closed",
  Stale: "stale",
} as const
export type ThreadFilterState = (typeof ThreadFilterState)[keyof typeof ThreadFilterState]

export const BODY_LIMIT = 1_048_576
export const REQUEST_LIMIT = 6 * BODY_LIMIT + 65_536
export const RESULT_LIMIT = 8 * BODY_LIMIT
export const CHUNK_LIMIT = 65_536
export const BULK_LIMIT = 100
export const DELIVERY_RECIPIENT_LIMIT = 4
export const FRAME_UUID = "00000000-0000-4000-8000-000000000000"

/** How many seconds longer each consecutive empty `read --wait` lasts, up to `wait.maxSeconds`. */
export const WAIT_RAMP_STEP_S = 60

/** `ttt send owner` notifies the human; no session or teammate may take the name (any case). */
export const OWNER = "owner"

/** Window, agent, and session names double as directory names, so keep them to a safe charset. */
export const NAME_RE = /^[A-Za-z0-9_-]+$/

/** A canonical lowercase UUID (any version): store incarnations and request IDs. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A short thread (`T20261217-4`) or message (`T20261217-4.3`) ID. */
export const SHORT_ID_RE = /^T\d{8}-\d+(?:\.\d+)?$/

export function assertName(value: string, label: string): void {
  if (!NAME_RE.test(value)) {
    throw new Error(`${label} may contain only letters, digits, underscores, and dashes: ${JSON.stringify(value)}`)
  }
}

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

/** Encode validated JSON values without invoking user-defined toJSON or changing array order. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>()
  const encode = (item: unknown): string => {
    if (item === null) return "null"
    if (typeof item === "string") {
      if (!item.isWellFormed()) throw new OperationError(OperationCode.InvalidUtf8)
      return JSON.stringify(item)
    }
    if (typeof item === "boolean") return item ? "true" : "false"
    if (typeof item === "number") {
      if (!Number.isSafeInteger(item)) throw new OperationError(OperationCode.InvalidRequest, "invalid integer")
      return JSON.stringify(item)
    }
    if (typeof item !== "object" || seen.has(item)) {
      throw new OperationError(OperationCode.InvalidRequest, "not an acyclic JSON value")
    }
    seen.add(item)
    let result: string
    if (Array.isArray(item)) {
      result = `[${Array.from(item, (entry: unknown) => encode(entry)).join(",")}]`
    } else {
      const proto: unknown = Object.getPrototypeOf(item)
      if (proto !== Object.prototype && proto !== null) {
        throw new OperationError(OperationCode.InvalidRequest, "not a JSON object")
      }
      const object = item as Record<string, unknown>
      result = `{${Object.keys(object).sort().map((key) => {
        if (!key.isWellFormed()) throw new OperationError(OperationCode.InvalidUtf8)
        return `${JSON.stringify(key)}:${encode(object[key])}`
      }).join(",")}}`
    }
    seen.delete(item)
    return result
  }
  return encode(value)
}

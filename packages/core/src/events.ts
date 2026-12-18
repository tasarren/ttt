import type { AnyEventEnvelope } from "@ttt/events"

import type { ChatKind } from "./constants.ts"
import type { DirectoryDataV1, IdentityViewV1, MessageViewV1, ReceiptViewV1 } from "./types.ts"

/**
 * Events emitted on the daemon's in-process bus and published over the daemon `subscribe` stream.
 * Every payload is strictly JSON-serializable.
 */
export type DaemonEventMap = {
  "daemon.started": { home: string; instanceId: string; incarnation: string; configRevision: string }
  "daemon.stopping": { home: string; instanceId: string }
  "daemon.mail.sent": {
    requestId: string
    op: "send" | "reply" | "broadcast"
    message: MessageViewV1
    receipts: ReceiptViewV1[]
  }
  "daemon.mail.read": { actor: IdentityViewV1; messageIds: string[] }
  "daemon.delivery.attempted": {
    token: string
    bindingId: string
    recipientId: string
    recipient: string
    channel: "wake" | "tmux"
    urgent: boolean
    refs: string[]
  }
  "daemon.delivery.completed": {
    token: string
    bindingId: string
    recipientId: string
    recipient: string
    channel: "wake" | "tmux" | "dropped"
    accepted: string[]
    retried: number
    dropped: number
  }
}

/**
 * Events emitted on the CLI's in-process bus and awaited on `flush()` before process exit.
 * Every payload is strictly JSON-serializable.
 */
export type CliEventMap = {
  "cli.command.finished": {
    command: string
    argv: readonly string[]
    mutating: boolean
    session: string
    directory?: DirectoryDataV1
    unreadChanged?: boolean
  }
  "cli.chat.joined": {
    actor: IdentityViewV1
    bindingId: string
    harness: ChatKind
    chat: string
    route: string | null
    paneId?: string
  }
  "cli.chat.shown": {
    actor?: IdentityViewV1
    paneId?: string
    label: string
  }
  "cli.teammate.left": {
    actor: IdentityViewV1
    panes: string[]
    handoff: string | null
  }
  "cli.read.gui": {
    paneId: string
    session: string
  }
  "cli.seat.claimed": {
    paneId: string
    teammate: string
  }
}

export type TttEventMap = DaemonEventMap & CliEventMap
export type DaemonEventName = keyof DaemonEventMap
export type CliEventName = keyof CliEventMap
export type DaemonEventEnvelope = AnyEventEnvelope<DaemonEventMap>
export type CliEventEnvelope = AnyEventEnvelope<CliEventMap>

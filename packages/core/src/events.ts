import type { AnyEventEnvelope } from "@ttt/events"

import type {
  DirectoryDataV1,
  IdentityViewV1,
  MessageViewV1,
  ReceiptViewV1,
  SessionViewV1,
  ThreadSummaryV1,
} from "./types.ts"
import type { DeliveryChannel, DeliveryMode, ThreadAction } from "./vocabularies.ts"

/** Domain-pure summary of a binding replaced during join or released during leave. */
export interface BindingRef {
  kind: string
  descriptor: string
  bindingId?: string
  route?: string | null
  socket?: string
}

/** Domain-pure summary of a binding associated with a session (e.g. during session rename). */
export interface SessionBindingRef {
  kind: string
  name: string
  socket?: string
}

/**
 * Events emitted on the daemon's in-process bus and published over the daemon `subscribe` stream.
 * Every payload is domain-pure and strictly JSON-serializable (no secrets, routes, or tmux/pane leaks).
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
  "daemon.mail.acked": { actor: IdentityViewV1; messageIds: string[]; note: string | null }
  "daemon.mail.cancelled": { actor: IdentityViewV1; messageIds: string[] }
  "daemon.thread.updated": { actor: IdentityViewV1; threadId: string; action: ThreadAction; thread: ThreadSummaryV1 }
  "daemon.session.created": { session: SessionViewV1; actor?: IdentityViewV1 }
  "daemon.session.renamed": { session: SessionViewV1; previousName: string }
  "daemon.teammate.joined": { actor: IdentityViewV1; bindingId: string; kind: string; replaced?: boolean }
  "daemon.teammate.renamed": { actor: IdentityViewV1; previousName: string }
  "daemon.teammate.left": { actor: IdentityViewV1; handoffPresent: boolean }
  "daemon.binding.released": { teammateId: string; teammate: string; kind: string; reason: string }
  "daemon.delivery.attempted": {
    token: string
    bindingId: string
    recipientId: string
    channel: DeliveryChannel
    mode: DeliveryMode
  }
  "daemon.delivery.completed": {
    token: string
    bindingId: string
    recipientId: string
    channel: DeliveryChannel
    accepted: string[]
    retried: number
    dropped: number
  }
}

/**
 * Events emitted on the CLI's in-process bus and awaited on `flush()` before process exit.
 * Every payload is domain-pure (zero `paneId`, `panes`, `windowName`, `tmux`, or harness fields).
 */
export type CliEventMap = {
  "cli.chat.joined": {
    actor: IdentityViewV1
    bindingId: string
    kind: string
    chat: string
    route: string | null
    replace: boolean
    replacedBindings: readonly BindingRef[]
    changed: boolean
  }
  "cli.chat.titled": {
    kind: string
    teammate: string
    title: string | undefined
  }
  "cli.teammate.renamed": {
    actor: IdentityViewV1
    previousName: string
  }
  "cli.teammate.left": {
    actor: IdentityViewV1
    releasedBindings: readonly BindingRef[]
    handoff: string | null
  }
  "cli.session.renamed": {
    session: SessionViewV1
    previousName: string
    bindings: readonly SessionBindingRef[]
  }
  "cli.command.finished": {
    command: string
    session: string
    mutating: boolean
    directory?: DirectoryDataV1
  }
}

export type TttEventMap = DaemonEventMap & CliEventMap
export type DaemonEventName = keyof DaemonEventMap
export type CliEventName = keyof CliEventMap
export type DaemonEventEnvelope = AnyEventEnvelope<DaemonEventMap>
export type CliEventEnvelope = AnyEventEnvelope<CliEventMap>

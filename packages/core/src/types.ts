import type { ChatKind, MessageKind, MessagePriority, ReceiptState, ThreadFilterState } from "./constants.ts"

// ---------------------------------------------------------------------------
// Board & mailbox domain DTOs (v1)
// ---------------------------------------------------------------------------

export type ActorRef = { sessionId: string; teammateId: string }
export type AuditV1 = { session: string; window: string } | null

/** Exact tmux evidence for one verified seat. Server generation scopes the session and pane. */
export type TmuxServerEvidenceV1 = { socketPath: string; bootId: string; pid: number; startTime: string }
export type TmuxSessionEvidenceV1 = { id: string; created: string }
export type TmuxPaneEvidenceV1 = { id: string; windowId: string }
export type TmuxEvidenceV1 = { version: 1; server: TmuxServerEvidenceV1; session: TmuxSessionEvidenceV1; pane: TmuxPaneEvidenceV1 }

/** Exact evidence for one verified tmux seat; shared so tmux/daemon/harnesses never cross-import. */
export interface TmuxBindingEvidence {
  server: TmuxServerEvidenceV1
  session: TmuxSessionEvidenceV1
  pane: TmuxPaneEvidenceV1
}

/** Raw stored seat descriptor passed to module seat probes; each module parses its own format. */
export interface SeatDescriptor {
  kind: "tmux" | "antigravity"
  descriptor: string
}

/** A first-call registration intent: requested names plus the exact evidence that selected this seat. */
export type RegistrationClaimV1 = {
  session: string
  teammate: string
  evidence: TmuxEvidenceV1
  absence?: TmuxServerEvidenceV1
  /** Every pane ID the client observed on the evidence's server generation; releases bindings to closed panes. */
  live?: string[]
}

/** Optional registration intent on a normal request; input actor/targets then carry placeholders. */
export type RegistrationV1 = { actor: RegistrationClaimV1; targets: { position: number; claim: RegistrationClaimV1 }[] }

/** The concrete identities a claim resolved to; the client uses them to validate the result. */
export type ResolvedRefsV1 = { actor: ActorRef; targets: ActorRef[] }

export type IdentityViewV1 = ActorRef & { session: string; teammate: string }
export type SessionViewV1 = { id: string; name: string }
export type BodyReferenceV1 = { kind: "reference"; messageId: string; bytes: number; sha256: string }
export type BodyV1 = { kind: "inline"; text: string } | BodyReferenceV1

export type MessageViewV1 = {
  messageId: string
  threadId: string
  creatorSessionId: string | null
  sender: IdentityViewV1
  recipients: IdentityViewV1[]
  timestamp: string
  kind: MessageKind
  priority: MessagePriority
  replyExpected: boolean
  inReplyTo: string | null
  subject: string | null
  replaceKey: string | null
  expiresAt: string | null
  body: BodyV1
  /** v0.2.4 short IDs (`T20261217-4.3`, `T20261217-4`) and the thread name; absent in results retained before. */
  ref?: string | null
  threadRef?: string | null
  threadName?: string | null
}
export type MessageHeaderV1 = Omit<MessageViewV1, "body"> & { preview: string; previewTruncated: boolean }

export type ReceiptViewV1 = {
  messageId: string
  recipientId: string
  seq: number | null
  state: ReceiptState
  enqueuedAt: string
  notifiedAt: string | null
  readAt: string | null
  readBy: AuditV1
  ackedAt: string | null
  ackedBy: AuditV1
  ackNote: string | null
  cancelledAt: string | null
  cancelledBy: AuditV1
  supersededAt: string | null
  supersededBy: string | null
}

export type PageKeyV1 = { timestamp: string; seq: number; messageId: string }

/** Send-with-wait intent: the thread wait opens in the send transaction. */
export type SendWaitV1 = { waitId: string; seconds: number }

/** Read-wait idle policy, resolved by the caller's config and frozen in the opening request. */
export type WaitPolicyV1 = { seconds: number; maxSeconds: number; maxIdle: number }

/** A wait deadline: same-boot uptime decides; after a reboot the wall deadline decides. */
export type WaitDeadlineV1 = { bootId: string; uptimeMs: number; wallMs: number }

export type WaitViewV1 = {
  actor: IdentityViewV1
  waitId: string
  state: "active" | "arrived" | "timed-out" | "interrupted"
  generation: number
  arrivalRequestId: string | null
  reason: string | null
}

export type MessageOptionsV1 = {
  actor: ActorRef
  targets: ActorRef[]
  body: string
  priority: MessagePriority
  replyExpected: boolean
  replaceKey: string | null
  ttlSeconds: number | null
  audit: AuditV1
  wait?: SendWaitV1
}

export type ThreadChoiceV1 = { thread?: string }

export type RequestInputV1 =
  | { op: "send"; input: MessageOptionsV1 & ThreadChoiceV1 & { subject: string | null } }
  | { op: "broadcast"; input: MessageOptionsV1 & ThreadChoiceV1 & { subject: string | null; audience: "explicit" } }
  | { op: "reply"; input: MessageOptionsV1 & { inReplyTo: string; audience: "sender" | "receiver" | "both" | "thread" | "explicit"; reopen?: boolean } }
  | { op: "read"; input: { actor: ActorRef; max: number; latest: boolean; only: string[] | null; audit: AuditV1; waitId?: string } }
  | { op: "wait"; input: { actor: ActorRef; waitId: string; timeoutSeconds: number | null; policy: WaitPolicyV1 } }
  | { op: "wait-claim"; input: { actor: ActorRef; waitId: string } }
  | { op: "register"; input: { actor: ActorRef } }
  | { op: "join"; input: { actor: ActorRef; session: string; teammate: string; harness: ChatKind; chat: string; replace: boolean; route: string | null; bootId: string | null } }
  | { op: "leave"; input: { actor: ActorRef; handoff: string | null; chat: string | null } }
  | { op: "rename"; input: { actor: ActorRef; name: string } }
  | { op: "session-create"; input: { actor: ActorRef; name: string } }
  | { op: "session-rename"; input: { actor: ActorRef; from: string; to: string } }
  | { op: "warnings"; input: { actor: ActorRef; warnSeconds: number; bindingId: string | null; maxBytes: number | null } }
  | { op: "thread-update"; input: { actor: ActorRef; threadId: string; action: "title" | "close" | "reopen"; title: string | null } }
  | { op: "wait-finish"; input: { actor: ActorRef; waitId: string; outcome: "timed-out" | "interrupted" } }
  | { op: "ack"; input: { actor: ActorRef; messageId: string; note: string | null; audit: AuditV1 } }
  | { op: "ack-all"; input: { actor: ActorRef; note: string | null; audit: AuditV1; previousRequestId: string | null } }
  | { op: "cancel"; input: { actor: ActorRef; selection: { kind: "ids"; messageIds: string[] } | { kind: "replace"; replaceKey: string }; audit: AuditV1; previousRequestId: string | null } }

export type RequestV1 = RequestInputV1 & {
  v: 1
  inputVersion: 1
  resultVersion: 1
  requestId: string
  incarnation: string
  configRevision: string
  caller: { mode: "explicit" }
}

export type BulkCursorV1<A = number | { storeSeq: number; position: number }> = {
  rootRequestId: string
  upper: number
  after: A
}

export type ThreadSummaryV1 = {
  threadId: string
  ref: string | null
  creatorSessionId: string | null
  subject: string | null
  state: "open" | "closed"
  closedAt: string | null
  closedBy: IdentityViewV1 | null
  rootSender: IdentityViewV1 | null
}

export type ResultDataV1 =
  | { op: "send" | "reply" | "broadcast"; data: { message: MessageViewV1; receipts: ReceiptViewV1[]; replaced: { messageId: string; recipientId: string }[]; wait?: { waitId: string; durationMs: number; deadline: WaitDeadlineV1 } } }
  | { op: "wait"; data: { actor: IdentityViewV1; waitId: string; outcome: "waiting" | "idle-exit"; policy: "default" | "explicit"; durationMs: number; deadline: WaitDeadlineV1 | null; emptyStreak: number } }
  | { op: "wait-claim" | "wait-finish"; data: WaitViewV1 }
  | { op: "register"; data: { actor: IdentityViewV1 } }
  | { op: "join"; data: { actor: IdentityViewV1; bindingId: string; changed: boolean; handoff: string | null } }
  | { op: "leave"; data: { actor: IdentityViewV1; panes: string[]; changed: boolean } }
  | { op: "rename"; data: { actor: IdentityViewV1; previousName: string | null; changed: boolean } }
  | { op: "session-create"; data: { session: SessionViewV1; changed: boolean } }
  | { op: "session-rename"; data: { session: SessionViewV1; previous: string; tmux: { socketPath: string; sessionId: string } | null; changed: boolean } }
  | { op: "warnings"; data: { actor: IdentityViewV1; warnings: { messageId: string; recipient: IdentityViewV1 }[] } }
  | { op: "thread-update"; data: { thread: ThreadSummaryV1; changed: boolean } }
  | { op: "read"; data: { actor: IdentityViewV1; items: { message: MessageViewV1; receipt: ReceiptViewV1 }[]; empty: boolean; remaining: number; cancelled: number; selection: "oldest" | "latest" } }
  | { op: "ack"; data: { receipt: ReceiptViewV1 } }
  | { op: "ack-all"; data: { actor: IdentityViewV1; receipts: ReceiptViewV1[]; skipped?: string[]; cursor: BulkCursorV1<number> | null } }
  | { op: "cancel"; data: { actor: IdentityViewV1; items: { messageId: string; recipientId: string; state: "cancelled" | "read" | "acked" | "superseded" | "missing"; changed: boolean }[]; cursor: BulkCursorV1<{ storeSeq: number; position: number }> | null } }

export type RetainedResultV1 = ResultDataV1 & { resultVersion: 1; kind: "snapshot" | "body-refs" }
export type OperationReply = {
  outcome: "committed" | "replay"
  result: RetainedResultV1
  resultText: string
  nextRequestId: string | null
  resolved: ResolvedRefsV1 | null
}
export type ResultLookup = (Omit<OperationReply, "outcome"> & { resolved: ResolvedRefsV1 }) | null

// ---------------------------------------------------------------------------
// Queries, directory, threads, notices & delivery DTOs
// ---------------------------------------------------------------------------

export type DirectorySessionV1 = { id: string; name: string; key: string }
export type DirectoryTeammateV1 = {
  id: string
  sessionId: string
  name: string
  key: string
  origin: string
  previousName: string | null
  left: boolean
}
export type DirectoryBindingV1 = { id: string; teammateId: string; kind: string; descriptor: string }
export type DirectoryDataV1 = {
  sessions: DirectorySessionV1[]
  teammates: DirectoryTeammateV1[]
  bindings: DirectoryBindingV1[]
  unread: { teammateId: string; count: number }[]
}

export type ThreadListItemV1 = {
  threadId: string
  ref: string | null
  creatorSessionId: string | null
  subject: string | null
  state: "open" | "closed"
  closedAt: string | null
  closedBy: IdentityViewV1 | null
  rootSender: IdentityViewV1 | null
  participants: IdentityViewV1[]
  participantsTruncated: boolean
  lastActivityAt: string
  messages: number
  unread: number
  stale: boolean
  fallback: string | null
  fallbackTruncated: boolean
}
export type ThreadsDataV1 = { session: string; threads: ThreadListItemV1[]; remaining: number; total: number }

export type NoticesInput = { bindings: string[]; max: number }
export type ThreadNotice = { threadId: string; unread: number; firstMessageId: string }
export type BindingNotice =
  | { bindingId: string; state: "stale" }
  | {
    bindingId: string
    state: "active"
    actor: IdentityViewV1
    eligible: number
    urgent: number
    waking: number
    suppressed: number
    threads: ThreadNotice[]
    remainingThreads: number
  }
export type NoticesData = { bindings: BindingNotice[] }

export type QueryInputV1 =
  | { op: "peek"; input: { actor: ActorRef; max: number; latest: boolean; only: string[] | null; from: ActorRef | null; headersOnly: boolean; after: PageKeyV1 | null } }
  | { op: "inbox"; input: { actor: ActorRef } }
  | { op: "status"; input: { messageId: string; max: number; afterPosition: number | null } }
  | { op: "thread"; input: { messageId: string; max: number; headersOnly: boolean; after: PageKeyV1 | null } }
  | { op: "threads"; input: { actor: ActorRef; session: string; state: ThreadFilterState | null; participant: string | null; poster: string | null; max: number; staleMinutes: number } }
  | { op: "notices"; input: NoticesInput }
  | { op: "directory"; input: { session: string | null } }
  | { op: "last-chat"; input: { kind: string; descriptor: string } }

export type QueryV1 = QueryInputV1 & { v: 1; queryVersion: 1; callId: string; incarnation: string }

export type PeekItemV1 = { message: MessageViewV1 | MessageHeaderV1; receipt: ReceiptViewV1 }
export type StatusItemV1 = { position: number; recipient: IdentityViewV1; receipt: ReceiptViewV1 | null }
export type ObservedDataV1 =
  | { op: "peek"; data: { actor: IdentityViewV1; items: PeekItemV1[]; unread: number; matching: number; remaining: number; cancelled: number; next: PageKeyV1 | null } }
  | { op: "inbox"; data: { actor: IdentityViewV1; counts: Record<ReceiptState, number>; eligibleUnread: number } }
  | { op: "status"; data: { message: MessageHeaderV1; receipts: StatusItemV1[]; remaining: number; nextPosition: number | null } }
  | { op: "thread"; data: { threadId: string; ref: string | null; creatorSessionId: string | null; subject: string | null; state: "open" | "closed"; closedAt: string | null; closedBy: IdentityViewV1 | null; rootSender: IdentityViewV1 | null; messages: (MessageViewV1 | MessageHeaderV1)[]; remaining: number; next: PageKeyV1 | null } }
  | { op: "threads"; data: ThreadsDataV1 }
  | { op: "notices"; data: NoticesData }
  | { op: "directory"; data: DirectoryDataV1 }
  | { op: "last-chat"; data: { teammate: IdentityViewV1 | null; active: boolean } }

export type ObservedResultV1 = ObservedDataV1 & { queryVersion: 1; kind: "snapshot" | "body-refs" }

export type QuietWindow = { quietMs: number; maxMs: number }
export type DeliveryWake = { kind: string; chat: string; route: string }
export type RecheckedAttempt = {
  refs: string[]
  senders: { name: string; count: number }[]
  unreadTotal: number
  urgent: boolean
  wake: DeliveryWake | null
  messages: MessageViewV1[]
}
export type DeliveryJob =
  | { op: "claim"; window: QuietWindow; recipients: number; panes: boolean; wake: boolean }
  | { op: "recheck"; token: string; bindingId: string; targetBindingId?: string }
  | { op: "finish"; token: string; bindingId: string; targetBindingId?: string; accepted: string[]; rest: "retry" | "drop"; read?: boolean }
  | { op: "release"; kind: "tmux" | "antigravity"; descriptor: string }
  | { op: "reset" }
  | { op: "seats" }
export type DeliveryAttempt = {
  token: string
  bindingId: string
  paneBindingId: string | null
  descriptor: string | null
  wake: DeliveryWake | null
  recipientId: string
  recipient: string
  urgent: boolean
  refs: string[]
  senders: { name: string; count: number }[]
  unreadTotal: number
}
export type DeliveryResult =
  | { op: "claim"; attempts: DeliveryAttempt[]; nextMs: number | null }
  | { op: "recheck"; attempt: RecheckedAttempt | null }
  | { op: "finish"; completed: number; retried: number; dropped: number }
  | { op: "release"; released: number }
  | { op: "reset"; cleared: number }
  | { op: "seats"; seats: { name: string; kind: "tmux" | "antigravity"; descriptor: string }[] }

// ---------------------------------------------------------------------------
// Saved records (layouts & session records)
// ---------------------------------------------------------------------------

export interface SavedLayout {
  name: string
  version: 1
  revision: number
  content: string
  data: string
  sourceSession?: string
  createdAt: string
  updatedAt: string
}

export interface SavedSessionRecord {
  session: string
  version: 1
  revision: number
  content: string
  data: string
  createdAt: string
  updatedAt: string
}

export interface SavedContent {
  version: number
  content: string
  data: string
  expectedRevision?: number
}

export interface SavedLayoutInput extends SavedContent {
  sourceSession?: string
}

export type RecordsRequestV1 =
  | { op: "layout-list" }
  | { op: "layout-get"; name: string }
  | { op: "layout-put"; name: string; input: SavedLayoutInput }
  | { op: "layout-delete"; name: string }
  | { op: "session-get"; session: string }
  | { op: "session-put"; session: string; input: SavedContent }

// ---------------------------------------------------------------------------
// Runtime settings, harness & remote transport configuration types
// ---------------------------------------------------------------------------

export interface TmuxTimingOptions {
  inputSettleMs: number
  postPasteMs: number
  enterPresses: number
  postSendMs: number
}

/** Config mode for the optional `@ttt/tmux` module (`"auto"` when absent). */
export type TmuxEnabledMode = boolean | "auto"

/** Raw `tmux` section in `config.jsonc` / `config.json` before `"auto"` is resolved against `PATH`. */
export interface TmuxConfig extends Partial<TmuxTimingOptions> {
  enabled?: TmuxEnabledMode
  badges?: boolean
}

export interface SerializedPattern {
  source: string
  flags: string
}

export interface SerializedHarness {
  name: string
  bin: string
  ready: SerializedPattern
  limited?: SerializedPattern
  note?: string
}

export interface ResolvedHarness {
  name: string
  bin: string
  ready: RegExp
  limited?: RegExp
  note?: string
}

export interface HarnessSettings {
  declared: Record<string, ResolvedHarness>
  defaultName?: string
  source: string
}

export interface RemoteTlsSettings {
  cert: string
  key: string
}

/** Optional remote WebSocket transport configuration (disabled by default). */
export interface RemoteSettings {
  enabled: boolean
  host: string
  port: number
  token?: string
  tls?: RemoteTlsSettings
}

/** Daemon-owned runtime settings loaded once at startup from `config.jsonc` or `config.json`. */
export interface RuntimeSettings {
  readMax: number
  staleMinutes: number
  wait: { seconds: number; maxSeconds: number; maxIdle: number }
  capture: { lines: number; maxLines: number }
  tmux: TmuxTimingOptions & {
    enabled: TmuxEnabledMode
    badges: boolean
  }
  harnesses: HarnessSettings
  wake: { enabled: boolean; warnSeconds: number }
  remote?: RemoteSettings
}

export type SerializedRuntimeSettings = Omit<RuntimeSettings, "harnesses"> & {
  harnesses: { declared: Record<string, SerializedHarness>; defaultName: string | null; source: string }
}

/** Caller-local process environment; never read from disk and never returned by daemon control. */
export interface CallerEnv {
  home: string
  currentPane: string | undefined
  path: string | undefined
  chats: { harness: ChatKind; chat: string }[]
  routeHomes: { opencodeState: string; codexHome: string; antigravityHome: string }
  antigravityServer: { address: string; token: string } | null
  remoteUrl?: string
  remoteToken?: string
}

export type Settings = RuntimeSettings & CallerEnv

/** Daemon instance and config revision snapshot pinned for one CLI invocation. */
export interface SnapshotRef {
  instanceId: string
  configRevision: string
}

// ---------------------------------------------------------------------------
// Daemon control & transport vocabularies
// ---------------------------------------------------------------------------

export const DaemonState = {
  Starting: "starting",
  Ready: "ready",
  Unavailable: "unavailable",
  Draining: "draining",
} as const
export type DaemonState = (typeof DaemonState)[keyof typeof DaemonState]

export const WorkerRole = {
  Writer: "writer",
  Reader: "reader",
} as const
export type WorkerRole = (typeof WorkerRole)[keyof typeof WorkerRole]

export const ControlCode = {
  Invalid: "INVALID_CONTROL",
  Unsupported: "UNSUPPORTED_CONTROL",
  Stale: "STALE_INSTANCE",
  Busy: "BUSY",
  Internal: "INTERNAL",
} as const
export type ControlCode = (typeof ControlCode)[keyof typeof ControlCode]

export const UnavailableCode = {
  Starting: "STARTING",
  Migration: "MIGRATION_REQUIRED",
  Restore: "RESTORE_REQUIRED",
  Newer: "STORE_NEWER",
  Unknown: "STORE_UNKNOWN",
} as const
export type UnavailableCode = (typeof UnavailableCode)[keyof typeof UnavailableCode]

export const TransportCode = {
  Unavailable: "APPLICATION_UNAVAILABLE",
  Draining: "DRAINING",
  Internal: "INTERNAL",
  Unauthorized: "UNAUTHORIZED",
} as const
export type TransportCode = (typeof TransportCode)[keyof typeof TransportCode]

export type ApplicationState =
  | { kind: "ready"; incarnation: string; schemaVersion: number; schemaDigest: string }
  | { kind: "unavailable"; code: UnavailableCode }

export type ControlRequest = { v: 1; callId: string } & (
  | { op: "status" }
  | { op: "config" }
  | { op: "stop"; instanceId: string }
)

export type StatusResponse = {
  v: 1
  callId: string
  kind: "status"
  home: string
  instanceId: string
  packageVersion: string
  configRevision: string
  control: { min: number; max: number }
  api: { min: number; max: number }
  state: DaemonState
  application: ApplicationState
}

export type ConfigResponse = {
  v: 1
  callId: string
  kind: "config"
  home: string
  instanceId: string
  configRevision: string
  file: string | null
  settings: SerializedRuntimeSettings
}

export type ControlResponse =
  | StatusResponse
  | ConfigResponse
  | { v: 1; callId: string; kind: "stop"; instanceId: string; state: "draining" }
  | { v: 1; callId: string | null; kind: "error"; code: ControlCode; instanceId: string }

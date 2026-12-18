import { sql } from "drizzle-orm"
import type { SQL } from "drizzle-orm"
import { check, foreignKey, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core"
import { MessageKind, MessagePriority, ReceiptState } from "./model.ts"

// `pnpm --filter @ttt/board run db:generate` regenerates migrations/ from this file; never edit the SQL by hand.

const TeammateOrigin = {
  Tmux: "tmux",
  Native: "native",
  Imported: "imported",
} as const
type TeammateOrigin = (typeof TeammateOrigin)[keyof typeof TeammateOrigin]

const OperationName = {
  Send: "send",
  Reply: "reply",
  Broadcast: "broadcast",
  Read: "read",
  Ack: "ack",
  AckAll: "ack-all",
  Cancel: "cancel",
  Wait: "wait",
  WaitFinish: "wait-finish",
  /** Never retained: a claim is live socket state, re-evaluated on every call. Listed for the wire vocabulary. */
  WaitClaim: "wait-claim",
} as const
type OperationName = (typeof OperationName)[keyof typeof OperationName]

const STAMP_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z"

const oneOf = (column: AnySQLiteColumn, vocabulary: Record<string, string>): SQL =>
  sql`${column} in (${sql.raw(Object.values(vocabulary).map((value) => `'${value}'`).join(", "))})`
const stamp = (column: AnySQLiteColumn): SQL => sql`${column} glob ${sql.raw(`'${STAMP_GLOB}'`)}`
const sha256 = (column: AnySQLiteColumn): SQL => sql`length(${column}) = 64 and ${column} not glob '*[^0-9a-f]*'`
const name = (column: AnySQLiteColumn): SQL => sql`${column} <> '' and ${column} not glob '*[^A-Za-z0-9_-]*'`
// Kit omits NOT NULL on a primary key, and SQLite admits NULL in a non-integer one.
const present = (column: AnySQLiteColumn): SQL => sql`${column} is not null`
const pair = (a: AnySQLiteColumn, b: AnySQLiteColumn): SQL => sql`(${a} is null) = (${b} is null)`

export const storeMeta = sqliteTable("store_meta", {
  id: integer("id").primaryKey(),
  schemaVersion: integer("schema_version").notNull(),
  minReaderVersion: integer("min_reader_version").notNull(),
  schemaDigest: text("schema_digest").notNull(),
  incarnation: text("incarnation").notNull(),
  createdAt: text("created_at").notNull(),
  writeCount: integer("write_count").notNull(),
}, (t) => [
  check("store_meta_singleton", sql`${t.id} = 1`),
  check("store_meta_schema_digest", sha256(t.schemaDigest)),
  check("store_meta_created_at", stamp(t.createdAt)),
  check("store_meta_write_count", sql`${t.writeCount} >= 0`),
])

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  nameKey: text("name_key").notNull().unique(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  check("sessions_key", present(t.id)),
  check("sessions_name", name(t.name)),
  check("sessions_name_key", sql`${t.nameKey} = lower(${t.name})`),
  check("sessions_created_at", stamp(t.createdAt)),
])

export const teammates = sqliteTable("teammates", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => sessions.id),
  name: text("name").notNull(),
  nameKey: text("name_key").notNull(),
  origin: text("origin").notNull(),
  createdAt: text("created_at").notNull(),
  /** v0.2.2: the one reserved earlier name. Session-wide uniqueness across both keys is writer-enforced. */
  previousName: text("previous_name"),
  previousNameKey: text("previous_name_key"),
  /** v0.2.4: absolute path `ttt leave --handoff` stored for the next join; the text is never read. */
  handoffPath: text("handoff_path"),
  /** v0.2.4: when `ttt leave` ran; any join clears it. Set: `left` (no auto-rejoin); unset with no binding: `offline`. */
  leftAt: text("left_at"),
}, (t) => [
  unique("teammates_session_name_key").on(t.sessionId, t.nameKey),
  check("teammates_key", present(t.id)),
  check("teammates_name", name(t.name)),
  check("teammates_name_key", sql`${t.nameKey} = lower(${t.name})`),
  check("teammates_origin", oneOf(t.origin, TeammateOrigin)),
  check("teammates_created_at", stamp(t.createdAt)),
  check("teammates_previous_name", sql`(${t.previousName} is null and ${t.previousNameKey} is null)
    or (${name(t.previousName)} and ${t.previousNameKey} = lower(${t.previousName}))`),
  index("teammates_previous_name").on(t.sessionId, t.previousNameKey).where(sql`${t.previousNameKey} is not null`),
])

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

export const runtimeBindings = sqliteTable("runtime_bindings", {
  id: text("id").primaryKey(),
  teammateId: text("teammate_id").notNull().references(() => teammates.id),
  kind: text("kind").notNull(),
  /** Canonical versioned descriptor of the verified runtime (server generation plus exact objects). */
  descriptor: text("descriptor").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
  /** Canonical JSON wake route address of a chat binding (REQ-37); never a secret. Null for tmux, shell and pre-v0.2.4 chats. */
  route: text("route"),
  /** v0.2.4: host boot ID when a chat joined; another boot proves the chat gone. Null is never taken over. */
  bootId: text("boot_id"),
}, (t) => [
  check("runtime_bindings_key", present(t.id)),
  check("runtime_bindings_kind", oneOf(t.kind, RuntimeBindingKind)),
  check("runtime_bindings_descriptor", sql`${t.descriptor} <> ''`),
  check("runtime_bindings_active", sql`${t.active} in (0, 1)`),
  check("runtime_bindings_created_at", stamp(t.createdAt)),
  /** At most one active pane and one active chat per teammate (DEC-146); a replacement gets a new immutable ID. */
  uniqueIndex("runtime_bindings_active_pane").on(t.teammateId).where(sql`${t.active} = 1 and ${t.kind} = 'tmux'`),
  uniqueIndex("runtime_bindings_active_chat").on(t.teammateId).where(sql`${t.active} = 1 and ${t.kind} <> 'tmux'`),
  uniqueIndex("runtime_bindings_active_descriptor").on(t.kind, t.descriptor).where(sql`${t.active} = 1`),
])

/** Verified tmux server/session evidence for a durable session; at most one active runtime per session. */
export const tmuxSessionBindings = sqliteTable("tmux_session_bindings", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => sessions.id),
  /** Canonical versioned server descriptor: socket path, boot ID, PID and process start time. */
  descriptor: text("descriptor").notNull(),
  sessionObjectId: text("session_object_id").notNull(),
  sessionCreated: text("session_created").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  check("tmux_session_bindings_key", present(t.id)),
  check("tmux_session_bindings_descriptor", sql`${t.descriptor} <> ''`),
  check("tmux_session_bindings_object", sql`${t.sessionObjectId} <> ''`),
  check("tmux_session_bindings_created", sql`${t.sessionCreated} <> ''`),
  check("tmux_session_bindings_active", sql`${t.active} in (0, 1)`),
  check("tmux_session_bindings_created_at", stamp(t.createdAt)),
  uniqueIndex("tmux_session_bindings_active_session").on(t.sessionId).where(sql`${t.active} = 1`),
  uniqueIndex("tmux_session_bindings_active_descriptor").on(t.descriptor).where(sql`${t.active} = 1`),
])

export const ThreadState = { Open: "open", Closed: "closed" } as const
export type ThreadState = (typeof ThreadState)[keyof typeof ThreadState]

/** `id` equals the root message ID, which may be absent after a legacy prune: no FK to messages. */
export const threads = sqliteTable("threads", {
  id: text("id").primaryKey(),
  creatorSessionId: text("creator_session_id").references(() => sessions.id),
  subject: text("subject"),
  createdAt: text("created_at").notNull(),
  state: text("state").notNull().default(ThreadState.Open),
  closedAt: text("closed_at"),
  closedBy: text("closed_by").references(() => teammates.id),
  /** Original poster; null when no root sender is known (a pruned root without a readable actor). */
  rootSenderId: text("root_sender_id").references(() => teammates.id),
  /** v0.2.4: short ID `T<YYYYMMDD>-<N>` (UTC creation day, N counts threads per day across the home). */
  ref: text("ref"),
}, (t) => [
  uniqueIndex("threads_ref").on(t.ref),
  check("threads_key", present(t.id)),
  check("threads_created_at", stamp(t.createdAt)),
  check("threads_state", oneOf(t.state, ThreadState)),
  check("threads_closed_at", stamp(t.closedAt)),
  check("threads_closed", sql`(${t.state} = 'closed') = (${t.closedAt} is not null) and (${t.closedAt} is null) = (${t.closedBy} is null)`),
  index("threads_open").on(t.creatorSessionId, t.createdAt).where(sql`${t.state} = 'open'`),
])

export const messages = sqliteTable("messages", {
  storeSeq: integer("store_seq").primaryKey({ autoIncrement: true }),
  id: text("id").notNull().unique(),
  threadId: text("thread_id").notNull().references(() => threads.id),
  senderId: text("sender_id").notNull().references(() => teammates.id),
  createdAt: text("created_at").notNull(),
  kind: text("kind").notNull(),
  priority: text("priority").notNull(),
  replyExpected: integer("reply_expected", { mode: "boolean" }).notNull(),
  inReplyTo: text("in_reply_to"),
  subject: text("subject"),
  replaceKey: text("replace_key"),
  expiresAt: text("expires_at"),
  body: text("body").notNull(),
  bodyBytes: integer("body_bytes").notNull(),
  bodySha256: text("body_sha256").notNull(),
  sourceMeta: text("source_meta"),
  /** v0.2.4: M of the short message ID `<thread ref>.<M>`; counts messages per thread from 1. */
  threadSeq: integer("thread_seq"),
}, (t) => [
  uniqueIndex("messages_thread_seq").on(t.threadId, t.threadSeq),
  index("messages_sender").on(t.senderId, t.threadId),
  index("messages_in_reply_to").on(t.inReplyTo).where(sql`${t.inReplyTo} is not null`),
  check("messages_kind", oneOf(t.kind, MessageKind)),
  check("messages_priority", oneOf(t.priority, MessagePriority)),
  check("messages_reply_expected", sql`${t.replyExpected} in (0, 1)`),
  check("messages_replace_key", sql`${t.replaceKey} <> ''`),
  check("messages_created_at", stamp(t.createdAt)),
  check("messages_expires_at", stamp(t.expiresAt)),
  check("messages_body_bytes", sql`${t.bodyBytes} >= 0`),
  check("messages_body_sha256", sha256(t.bodySha256)),
  index("messages_thread_order").on(t.threadId, t.createdAt, t.id),
  index("messages_replacement").on(t.senderId, t.replaceKey, t.storeSeq).where(sql`${t.replaceKey} is not null`),
  index("messages_expiry").on(t.expiresAt).where(sql`${t.expiresAt} is not null`),
])

export const messageRecipients = sqliteTable("message_recipients", {
  messageId: text("message_id").notNull().references(() => messages.id),
  position: integer("position").notNull(),
  teammateId: text("teammate_id").notNull().references(() => teammates.id),
}, (t) => [
  primaryKey({ columns: [t.messageId, t.position] }),
  unique("message_recipients_teammate").on(t.messageId, t.teammateId),
  check("message_recipients_position", sql`${t.position} >= 0`),
])

export const receipts = sqliteTable("receipts", {
  messageId: text("message_id").notNull(),
  recipientId: text("recipient_id").notNull(),
  state: text("state").notNull(),
  mailboxSeq: integer("mailbox_seq"),
  enqueuedAt: text("enqueued_at").notNull(),
  notifiedAt: text("notified_at"),
  /** When the sender saw "could not wake"; this row is the once-per-message-and-recipient key. */
  wakeWarnedAt: text("wake_warned_at"),
  readAt: text("read_at"),
  ackedAt: text("acked_at"),
  cancelledAt: text("cancelled_at"),
  supersededAt: text("superseded_at"),
  ackNote: text("ack_note"),
  supersededBy: text("superseded_by"),
  readBySession: text("read_by_session"),
  readByWindow: text("read_by_window"),
  ackedBySession: text("acked_by_session"),
  ackedByWindow: text("acked_by_window"),
  cancelledBySession: text("cancelled_by_session"),
  cancelledByWindow: text("cancelled_by_window"),
  sourceRecord: text("source_record"),
}, (t) => [
  primaryKey({ columns: [t.messageId, t.recipientId] }),
  foreignKey({
    name: "receipts_recipient_fk",
    columns: [t.messageId, t.recipientId],
    foreignColumns: [messageRecipients.messageId, messageRecipients.teammateId],
  }),
  check("receipts_state", oneOf(t.state, ReceiptState)),
  check("receipts_mailbox_seq", sql`${t.sourceRecord} is not null or (${t.mailboxSeq} is not null and ${t.mailboxSeq} > 0)`),
  check("receipts_enqueued_at", stamp(t.enqueuedAt)),
  check("receipts_notified_at", stamp(t.notifiedAt)),
  check("receipts_wake_warned_at", stamp(t.wakeWarnedAt)),
  check("receipts_read_at", stamp(t.readAt)),
  check("receipts_acked_at", stamp(t.ackedAt)),
  check("receipts_cancelled_at", stamp(t.cancelledAt)),
  check("receipts_superseded_at", stamp(t.supersededAt)),
  check("receipts_read_by", pair(t.readBySession, t.readByWindow)),
  check("receipts_acked_by", pair(t.ackedBySession, t.ackedByWindow)),
  check("receipts_cancelled_by", pair(t.cancelledBySession, t.cancelledByWindow)),
  check("receipts_state_facts", sql`${t.sourceRecord} is not null or case ${t.state}
    when 'read' then ${t.readAt} is not null
    when 'acked' then ${t.ackedAt} is not null
    when 'cancelled' then ${t.cancelledAt} is not null
    when 'superseded' then ${t.supersededAt} is not null
    else 1 end`),
  index("receipts_mailbox").on(t.recipientId, t.state),
])

export const mailboxSequences = sqliteTable("mailbox_sequences", {
  teammateId: text("teammate_id").primaryKey().references(() => teammates.id),
  nextSeq: integer("next_seq").notNull(),
}, (t) => [
  check("mailbox_sequences_key", present(t.teammateId)),
  check("mailbox_sequences_next_seq", sql`${t.nextSeq} > 0`),
])

export const operationResults = sqliteTable("operation_results", {
  requestId: text("request_id").primaryKey(),
  incarnation: text("incarnation").notNull(),
  op: text("op").notNull(),
  actorId: text("actor_id").notNull().references(() => teammates.id),
  inputVersion: integer("input_version").notNull(),
  resultVersion: integer("result_version").notNull(),
  request: text("request").notNull(),
  result: text("result").notNull(),
  previousRequestId: text("previous_request_id").unique().references((): AnySQLiteColumn => operationResults.requestId),
  committedAt: text("committed_at").notNull(),
}, (t) => [
  check("operation_results_key", present(t.requestId)),
  check("operation_results_op", oneOf(t.op, OperationName)),
  check("operation_results_committed_at", stamp(t.committedAt)),
])

export const operationResultBodies = sqliteTable("operation_result_bodies", {
  requestId: text("request_id").notNull().references(() => operationResults.requestId),
  position: integer("position").notNull(),
  messageId: text("message_id").notNull().references(() => messages.id),
}, (t) => [
  primaryKey({ columns: [t.requestId, t.position] }),
  check("operation_result_bodies_position", sql`${t.position} >= 0`),
  index("operation_result_bodies_message").on(t.messageId),
])

const WaitKind = { Any: "any", Thread: "thread" } as const
type WaitKind = (typeof WaitKind)[keyof typeof WaitKind]
const WaitState = { Active: "active", Arrived: "arrived", TimedOut: "timed-out", Interrupted: "interrupted" } as const
type WaitState = (typeof WaitState)[keyof typeof WaitState]
/** `default` follows the idle ramp, `explicit` bypasses it, `send` is a send-with-wait duration. */
const WaitPolicy = { Default: "default", Explicit: "explicit", Send: "send" } as const
type WaitPolicy = (typeof WaitPolicy)[keyof typeof WaitPolicy]

/**
 * One logical wait: original actor, expectation, frozen policy and deadline, current daemon socket claim
 * and terminal outcome. `any` waits are opened by a `wait` operation; `thread` waits by a send-with-wait.
 */
export const waits = sqliteTable("waits", {
  id: text("id").primaryKey(),
  actorId: text("actor_id").notNull().references(() => teammates.id),
  kind: text("kind").notNull(),
  threadId: text("thread_id").references(() => threads.id),
  openedBy: text("opened_by").notNull().unique().references(() => operationResults.requestId),
  audience: text("audience").notNull(),
  policy: text("policy").notNull(),
  durationMs: integer("duration_ms").notNull(),
  bootId: text("boot_id").notNull(),
  uptimeDeadlineMs: integer("uptime_deadline_ms").notNull(),
  wallDeadlineMs: integer("wall_deadline_ms").notNull(),
  claim: text("claim"),
  generation: integer("generation").notNull(),
  state: text("state").notNull(),
  reason: text("reason"),
  arrivalRequestId: text("arrival_request_id").references(() => operationResults.requestId),
}, (t) => [
  check("waits_key", present(t.id)),
  check("waits_kind", oneOf(t.kind, WaitKind)),
  check("waits_thread", sql`(${t.kind} = 'thread') = (${t.threadId} is not null)`),
  check("waits_state", oneOf(t.state, WaitState)),
  check("waits_policy", oneOf(t.policy, WaitPolicy)),
  check("waits_terminal_claim", sql`${t.state} = 'active' or ${t.claim} is null`),
  check("waits_reason", sql`${t.reason} is null or ${t.state} = 'interrupted'`),
  check("waits_arrival", sql`(${t.state} = 'arrived') = (${t.arrivalRequestId} is not null)`),
  check("waits_numbers", sql`${t.durationMs} > 0 and ${t.generation} >= 0`),
  index("waits_actor").on(t.actorId, t.state),
  index("waits_claim").on(t.claim),
])

/** Consecutive empty read-wait completions per teammate, with the clock of the last change. */
export const idleStreaks = sqliteTable("idle_streaks", {
  teammateId: text("teammate_id").primaryKey().references(() => teammates.id),
  count: integer("count").notNull(),
  bootId: text("boot_id").notNull(),
  uptimeMs: integer("uptime_ms").notNull(),
  wallMs: integer("wall_ms").notNull(),
}, (t) => [
  check("idle_streaks_key", present(t.teammateId)),
  check("idle_streaks_count", sql`${t.count} >= 0`),
])

/**
 * Pending active (tmux) notice work per unread receipt. `batch_ms` is the original batch start and never
 * changes: normal due = batch + the recipient's window, urgent due = batch. `retry_ms` spaces failed attempts.
 * `token`/`binding_id` mark one in-flight attempt. Claim removes rows whose receipt is no longer unread;
 * completion removes accepted rows.
 */
export const deliveries = sqliteTable("deliveries", {
  messageId: text("message_id").notNull(),
  recipientId: text("recipient_id").notNull(),
  priority: text("priority").notNull(),
  batchMs: integer("batch_ms").notNull(),
  retryMs: integer("retry_ms"),
  attempts: integer("attempts").notNull(),
  token: text("token"),
  bindingId: text("binding_id").references(() => runtimeBindings.id),
}, (t) => [
  primaryKey({ columns: [t.messageId, t.recipientId] }),
  foreignKey({ name: "deliveries_receipt_fk", columns: [t.messageId, t.recipientId], foreignColumns: [receipts.messageId, receipts.recipientId] }),
  check("deliveries_priority", oneOf(t.priority, MessagePriority)),
  check("deliveries_numbers", sql`${t.batchMs} >= 0 and ${t.attempts} >= 0 and (${t.retryMs} is null or ${t.retryMs} >= 0)`),
  check("deliveries_attempt", pair(t.token, t.bindingId)),
  index("deliveries_recipient").on(t.recipientId),
  index("deliveries_token").on(t.token),
])

/**
 * Minimal restart-safe metadata for accepted normal wakes the route can withdraw (OpenCode).
 * Never stores secrets: `registration` is only the original service registration file path used by the POST.
 * Bounded by TTL, row cap and withdrawal retry cap.
 */
export const queuedWakes = sqliteTable("queued_wakes", {
  token: text("token").primaryKey(),
  bindingId: text("binding_id").notNull().references(() => runtimeBindings.id),
  externalId: text("external_id").notNull(),
  /** Original OpenCode registration file path used by the accepted POST; never URL credentials or password. */
  registration: text("registration").notNull(),
  /** Canonical JSON array of referenced message IDs. */
  refs: text("refs").notNull(),
  createdAt: text("created_at").notNull(),
  attempts: integer("attempts").notNull(),
  retryMs: integer("retry_ms"),
}, (t) => [
  check("queued_wakes_key", present(t.token)),
  check("queued_wakes_external_id", sql`${t.externalId} <> ''`),
  check("queued_wakes_registration", sql`${t.registration} <> ''`),
  check("queued_wakes_refs", sql`${t.refs} <> ''`),
  check("queued_wakes_created_at", stamp(t.createdAt)),
  check("queued_wakes_numbers", sql`${t.attempts} >= 0 and (${t.retryMs} is null or ${t.retryMs} >= 0)`),
  index("queued_wakes_created").on(t.createdAt),
])

/** One completed offline import; exact source evidence remains alongside normalized domain rows. */
export const importLedger = sqliteTable("import_ledger", {
  id: integer("id").primaryKey(),
  importedAt: text("imported_at").notNull(),
  sourceDigest: text("source_digest").notNull(),
  sourceManifest: text("source_manifest").notNull(),
  identityMapping: text("identity_mapping").notNull(),
  report: text("report").notNull(),
}, (t) => [
  check("import_ledger_singleton", sql`${t.id} = 1`),
  check("import_ledger_imported_at", stamp(t.importedAt)),
  check("import_ledger_source_digest", sha256(t.sourceDigest)),
])

/** A saved tmux layout: stable name, exact JSONC bytes, canonical parsed data and a revision. */
export const layouts = sqliteTable("layouts", {
  name: text("name").primaryKey(),
  version: integer("version").notNull(),
  revision: integer("revision").notNull(),
  content: text("content").notNull(),
  data: text("data").notNull(),
  sourceSession: text("source_session"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [
  check("layouts_key", present(t.name)),
  check("layouts_name", name(t.name)),
  check("layouts_version", sql`${t.version} = 1`),
  check("layouts_revision", sql`${t.revision} >= 1`),
  check("layouts_content", sql`${t.content} <> ''`),
  check("layouts_data", sql`${t.data} <> ''`),
  check("layouts_source_session", sql`${t.sourceSession} is null or ${t.sourceSession} <> ''`),
  check("layouts_created_at", stamp(t.createdAt)),
  check("layouts_updated_at", stamp(t.updatedAt)),
])

/** What `ttt session create --tmux` or `ttt tmux restore` wrote for one session, with exact source text and a revision. */
export const sessionRecords = sqliteTable("session_records", {
  session: text("session").primaryKey(),
  version: integer("version").notNull(),
  revision: integer("revision").notNull(),
  content: text("content").notNull(),
  data: text("data").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [
  check("session_records_key", present(t.session)),
  check("session_records_session", name(t.session)),
  check("session_records_version", sql`${t.version} = 1`),
  check("session_records_revision", sql`${t.revision} >= 1`),
  check("session_records_content", sql`${t.content} <> ''`),
  check("session_records_data", sql`${t.data} <> ''`),
  check("session_records_created_at", stamp(t.createdAt)),
  check("session_records_updated_at", stamp(t.updatedAt)),
])

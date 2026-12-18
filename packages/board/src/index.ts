import type { TttModule } from "@ttt/core"

export {
  BODY_LIMIT,
  CHAT_KINDS,
  CHUNK_LIMIT,
  DELIVERY_RECIPIENT_LIMIT,
  MessageKind,
  MessagePriority,
  NAME_RE,
  NATIVE_HARNESSES,
  OWNER,
  OperationCode,
  OperationError,
  REQUEST_LIMIT,
  RESULT_LIMIT,
  ReceiptState,
  SHORT_ID_RE,
  SavedRecordError,
  SavedRecordErrorCode,
  ThreadFilterState,
  UUID_RE,
  assertName,
  assertNewName,
  canonicalJson,
  isErrno,
} from "@ttt/core"
export type {
  ActorRef,
  AuditV1,
  BindingNotice,
  BodyReferenceV1,
  ChatKind,
  DeliveryAttempt,
  DeliveryJob,
  DeliveryResult,
  DirectoryDataV1,
  IdentityViewV1,
  MessageHeaderV1,
  MessageViewV1,
  NoticesData,
  ObservedResultV1,
  OperationReply,
  QueryV1,
  QuietWindow,
  ReceiptViewV1,
  RegistrationClaimV1,
  RegistrationV1,
  RequestV1,
  ResolvedRefsV1,
  RetainedResultV1,
  SavedLayout,
  SavedSessionRecord,
  ThreadListItemV1,
  ThreadSummaryV1,
  ThreadsDataV1,
  TmuxServerEvidenceV1,
  WaitDeadlineV1,
  WaitPolicyV1,
} from "@ttt/core"

export {
  BoardDatabase,
  ForceRefusedError,
  ImportStoreError,
  SCHEMA_DIGEST,
  SCHEMA_VERSION,
  StoreError,
  StoreErrorCode,
  createImportedStore,
  inspectStore,
  openReader,
  openWriter,
  rebuildImportedStore,
  replaceIncarnation,
  settleStore,
  snapshotStore,
} from "@ttt/engine"
export type { ImportSeed } from "@ttt/engine"

export { MailboxOperations } from "./operations/mailbox.ts"
export type { WaitContext } from "./operations/waits.ts"
export { isBulk, parseClaimedRequest, parseRequest, tmuxServerEvidence } from "./operations/boundary.ts"
export { IdentityOperations } from "./operations/identities.ts"
export { LayoutOperations, decodeRecordsResult, parseRecordsRequest, recordsResult } from "./operations/layouts.ts"
export type { RecordsRequestV1 } from "./operations/layouts.ts"
export { decodeResult, decodeRetained } from "./operations/results.ts"
export { decodeObserved } from "./operations/queries.ts"
export { bodyReferences } from "./operations/views.ts"
export { wakeWarningLine } from "./operations/warnings.ts"

/** Domain module descriptor for `@ttt/board` (commands wired in TASK-77). */
export const boardModule: TttModule = {
  name: "board",
}

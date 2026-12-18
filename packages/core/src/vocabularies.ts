import { RuntimeBindingKind } from "./constants.ts"

export const RequestOp = {
  Send: "send",
  Reply: "reply",
  Broadcast: "broadcast",
  Read: "read",
  Ack: "ack",
  AckAll: "ack-all",
  Cancel: "cancel",
  Wait: "wait",
  WaitClaim: "wait-claim",
  WaitFinish: "wait-finish",
  Register: "register",
  Join: "join",
  Leave: "leave",
  Rename: "rename",
  SessionCreate: "session-create",
  SessionRename: "session-rename",
  Warnings: "warnings",
  ThreadUpdate: "thread-update",
} as const
export type RequestOp = (typeof RequestOp)[keyof typeof RequestOp]

export const QueryOp = {
  Peek: "peek",
  Inbox: "inbox",
  Status: "status",
  Thread: "thread",
  Threads: "threads",
  Notices: "notices",
  Directory: "directory",
  LastChat: "last-chat",
} as const
export type QueryOp = (typeof QueryOp)[keyof typeof QueryOp]

export const RecordsOp = {
  LayoutList: "layout.list",
  LayoutGet: "layout.get",
  LayoutPut: "layout.put",
  RecordList: "record.list",
  RecordGet: "record.get",
  RecordPut: "record.put",
} as const
export type RecordsOp = (typeof RecordsOp)[keyof typeof RecordsOp]

export const ReplyAudience = {
  Sender: "sender",
  Receiver: "receiver",
  Both: "both",
  Thread: "thread",
  Explicit: "explicit",
} as const
export type ReplyAudience = (typeof ReplyAudience)[keyof typeof ReplyAudience]

export const BroadcastAudience = {
  Explicit: "explicit",
} as const
export type BroadcastAudience = (typeof BroadcastAudience)[keyof typeof BroadcastAudience]

export const DeliveryChannel = {
  Wake: "wake",
  Tmux: "tmux",
  Dropped: "dropped",
} as const
export type DeliveryChannel = (typeof DeliveryChannel)[keyof typeof DeliveryChannel]

export const DeliveryMode = {
  Retry: "retry",
  Drop: "drop",
} as const
export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode]

export const SeatKind = RuntimeBindingKind
export type SeatKind = RuntimeBindingKind

export const HarnessName = {
  Claude: "claude",
  OpenCode: "opencode",
  OpenCode2: "opencode2",
  Codex: "codex",
} as const
export type HarnessName = (typeof HarnessName)[keyof typeof HarnessName]

export const DaemonEvent = {
  Started: "daemon.started",
  Stopping: "daemon.stopping",
  MailSent: "daemon.mail.sent",
  MailRead: "daemon.mail.read",
  MailAcked: "daemon.mail.acked",
  MailCancelled: "daemon.mail.cancelled",
  ThreadUpdated: "daemon.thread.updated",
  SessionCreated: "daemon.session.created",
  SessionRenamed: "daemon.session.renamed",
  TeammateJoined: "daemon.teammate.joined",
  TeammateRenamed: "daemon.teammate.renamed",
  TeammateLeft: "daemon.teammate.left",
  BindingReleased: "daemon.binding.released",
  DeliveryAttempted: "daemon.delivery.attempted",
  DeliveryCompleted: "daemon.delivery.completed",
} as const
export type DaemonEvent = (typeof DaemonEvent)[keyof typeof DaemonEvent]

export const CliEvent = {
  ChatJoined: "cli.chat.joined",
  ChatTitled: "cli.chat.titled",
  TeammateRenamed: "cli.teammate.renamed",
  TeammateLeft: "cli.teammate.left",
  SessionRenamed: "cli.session.renamed",
  CommandFinished: "cli.command.finished",
} as const
export type CliEvent = (typeof CliEvent)[keyof typeof CliEvent]

export const ControlOp = {
  Status: "status",
  Config: "config",
  Stop: "stop",
} as const
export type ControlOp = (typeof ControlOp)[keyof typeof ControlOp]

export const ThreadAction = {
  Title: "title",
  Close: "close",
  Reopen: "reopen",
} as const
export type ThreadAction = (typeof ThreadAction)[keyof typeof ThreadAction]

export const WaitOutcome = {
  TimedOut: "timed-out",
  Interrupted: "interrupted",
} as const
export type WaitOutcome = (typeof WaitOutcome)[keyof typeof WaitOutcome]

export const CancelSelectionKind = {
  Ids: "ids",
  Replace: "replace",
} as const
export type CancelSelectionKind = (typeof CancelSelectionKind)[keyof typeof CancelSelectionKind]

export const CallerMode = {
  Explicit: "explicit",
} as const
export type CallerMode = (typeof CallerMode)[keyof typeof CallerMode]

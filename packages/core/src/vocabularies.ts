import { z } from "zod"

import {
  CHAT_KINDS,
  MessageKind,
  MessagePriority,
  ReceiptState,
  RuntimeBindingKind,
  ThreadFilterState,
  ThreadState,
} from "./constants.ts"
import { OperationCode } from "./errors.ts"
import { ControlCode, DaemonState, UnavailableCode, WorkerRole } from "./types.ts"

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
export const RequestOpSchema = z.enum(RequestOp)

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
export const QueryOpSchema = z.enum(QueryOp)

export const RecordsOp = {
  LayoutList: "layout.list",
  LayoutGet: "layout.get",
  LayoutPut: "layout.put",
  RecordList: "record.list",
  RecordGet: "record.get",
  RecordPut: "record.put",
} as const
export type RecordsOp = (typeof RecordsOp)[keyof typeof RecordsOp]
export const RecordsOpSchema = z.enum(RecordsOp)

export const ReplyAudience = {
  Sender: "sender",
  Receiver: "receiver",
  Both: "both",
  Thread: "thread",
  Explicit: "explicit",
} as const
export type ReplyAudience = (typeof ReplyAudience)[keyof typeof ReplyAudience]
export const ReplyAudienceSchema = z.enum(ReplyAudience)

export const BroadcastAudience = {
  Explicit: "explicit",
} as const
export type BroadcastAudience = (typeof BroadcastAudience)[keyof typeof BroadcastAudience]
export const BroadcastAudienceSchema = z.enum(BroadcastAudience)

export const DeliveryChannel = {
  Wake: "wake",
  Tmux: "tmux",
  Dropped: "dropped",
} as const
export type DeliveryChannel = (typeof DeliveryChannel)[keyof typeof DeliveryChannel]
export const DeliveryChannelSchema = z.enum(DeliveryChannel)

export const DeliveryMode = {
  Retry: "retry",
  Drop: "drop",
} as const
export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode]
export const DeliveryModeSchema = z.enum(DeliveryMode)

export const SeatKind = RuntimeBindingKind
export type SeatKind = RuntimeBindingKind
export const SeatKindSchema = z.enum(SeatKind)

export const HarnessName = {
  Claude: "claude",
  OpenCode: "opencode",
  OpenCode2: "opencode2",
  Codex: "codex",
} as const
export type HarnessName = (typeof HarnessName)[keyof typeof HarnessName]
export const HarnessNameSchema = z.enum(HarnessName)

export const DaemonEvent = {
  Started: "daemon.started",
  Stopping: "daemon.stopping",
  MailSent: "daemon.mail.sent",
  MailRead: "daemon.mail.read",
  DeliveryAttempted: "daemon.delivery.attempted",
  DeliveryCompleted: "daemon.delivery.completed",
} as const
export type DaemonEvent = (typeof DaemonEvent)[keyof typeof DaemonEvent]
export const DaemonEventSchema = z.enum(DaemonEvent)

export const CliEvent = {
  CommandFinished: "cli.command.finished",
  ChatJoined: "cli.chat.joined",
  ChatShown: "cli.chat.shown",
  TeammateLeft: "cli.teammate.left",
  ReadGui: "cli.read.gui",
  SeatClaimed: "cli.seat.claimed",
} as const
export type CliEvent = (typeof CliEvent)[keyof typeof CliEvent]
export const CliEventSchema = z.enum(CliEvent)

export const ControlOp = {
  Status: "status",
  Config: "config",
  Stop: "stop",
} as const
export type ControlOp = (typeof ControlOp)[keyof typeof ControlOp]
export const ControlOpSchema = z.enum(ControlOp)

export const ThreadAction = {
  Title: "title",
  Close: "close",
  Reopen: "reopen",
} as const
export type ThreadAction = (typeof ThreadAction)[keyof typeof ThreadAction]
export const ThreadActionSchema = z.enum(ThreadAction)

export const WaitOutcome = {
  TimedOut: "timed-out",
  Interrupted: "interrupted",
} as const
export type WaitOutcome = (typeof WaitOutcome)[keyof typeof WaitOutcome]
export const WaitOutcomeSchema = z.enum(WaitOutcome)

export const CancelSelectionKind = {
  Ids: "ids",
  Replace: "replace",
} as const
export type CancelSelectionKind = (typeof CancelSelectionKind)[keyof typeof CancelSelectionKind]
export const CancelSelectionKindSchema = z.enum(CancelSelectionKind)

export const CallerMode = {
  Explicit: "explicit",
} as const
export type CallerMode = (typeof CallerMode)[keyof typeof CallerMode]
export const CallerModeSchema = z.enum(CallerMode)

export const MessageKindSchema = z.enum(MessageKind)
export const MessagePrioritySchema = z.enum(MessagePriority)
export const ReceiptStateSchema = z.enum(ReceiptState)
export const ThreadStateSchema = z.enum(ThreadState)
export const ThreadFilterStateSchema = z.enum(ThreadFilterState)
export const ChatKindSchema = z.enum(CHAT_KINDS)
export const OperationCodeSchema = z.enum(OperationCode)
export const ControlCodeSchema = z.enum(ControlCode)
export const DaemonStateSchema = z.enum(DaemonState)
export const UnavailableCodeSchema = z.enum(UnavailableCode)
export const WorkerRoleSchema = z.enum(WorkerRole)

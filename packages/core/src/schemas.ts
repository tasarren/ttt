import { z } from "zod"

import {
  CHAT_KINDS,
  MessageKind,
  MessagePriority,
  ReceiptState,
  ThreadFilterState,
  ThreadState,
} from "./constants.ts"
import { OperationCode } from "./errors.ts"
import { ControlCode, DaemonState, UnavailableCode, WorkerRole } from "./types.ts"
import {
  BroadcastAudience,
  CallerMode,
  CancelSelectionKind,
  CliEvent,
  ControlOp,
  DaemonEvent,
  DeliveryChannel,
  DeliveryMode,
  HarnessName,
  QueryOp,
  RecordsOp,
  ReplyAudience,
  RequestOp,
  SeatKind,
  ThreadAction,
  WaitOutcome,
} from "./vocabularies.ts"

export const RequestOpSchema = z.enum(RequestOp)
export const QueryOpSchema = z.enum(QueryOp)
export const RecordsOpSchema = z.enum(RecordsOp)
export const ReplyAudienceSchema = z.enum(ReplyAudience)
export const BroadcastAudienceSchema = z.enum(BroadcastAudience)
export const DeliveryChannelSchema = z.enum(DeliveryChannel)
export const DeliveryModeSchema = z.enum(DeliveryMode)
export const SeatKindSchema = z.enum(SeatKind)
export const HarnessNameSchema = z.enum(HarnessName)
export const DaemonEventSchema = z.enum(DaemonEvent)
export const CliEventSchema = z.enum(CliEvent)
export const ControlOpSchema = z.enum(ControlOp)
export const ThreadActionSchema = z.enum(ThreadAction)
export const WaitOutcomeSchema = z.enum(WaitOutcome)
export const CancelSelectionKindSchema = z.enum(CancelSelectionKind)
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

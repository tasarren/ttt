/** An error whose message is meant for the operator; exit code 2 means "bad usage or config". */
export class CliError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = "CliError"
    this.exitCode = exitCode
  }
}

export function usageError(message: string): CliError {
  return new CliError(`${message} (see: ttt --help)`, 2)
}

/** The text of any thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs a board name check: a refusal becomes a usage error, or a config error naming FILE (exit 2 both). */
export function checkName(check: () => void, file?: string): void {
  try {
    check()
  } catch(error) {
    throw file === undefined ? usageError(errorMessage(error)) : new CliError(`${file}: ${errorMessage(error)}`, 2)
  }
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code
}

export const OperationCode = {
  UnsupportedVersion: "UNSUPPORTED_VERSION",
  UnknownField: "UNKNOWN_FIELD",
  InvalidRequest: "INVALID_REQUEST",
  InvalidUtf8: "INVALID_UTF8",
  FrameTooLarge: "FRAME_TOO_LARGE",
  BodyTooLarge: "BODY_TOO_LARGE",
  UnknownActor: "UNKNOWN_ACTOR",
  UnknownTarget: "UNKNOWN_TARGET",
  UnknownMessage: "UNKNOWN_MESSAGE",
  StaleTarget: "STALE_TARGET",
  NotRecipient: "NOT_RECIPIENT",
  NotSender: "NOT_SENDER",
  MessageExpired: "MESSAGE_EXPIRED",
  ReceiptTerminal: "RECEIPT_TERMINAL",
  RequestKeyConflict: "REQUEST_KEY_CONFLICT",
  IncarnationMismatch: "STORE_INCARNATION_MISMATCH",
  ConfigMismatch: "CONFIG_REVISION_MISMATCH",
  ResultTooLarge: "RESULT_TOO_LARGE",
  IncompatibleResult: "INCOMPATIBLE_RESULT",
  InvalidContinuation: "INVALID_CONTINUATION",
  ContinuationConflict: "CONTINUATION_CONFLICT",
  Busy: "BUSY",
  SessionConflict: "SESSION_CONFLICT",
  IdentityConflict: "IDENTITY_CONFLICT",
  IdentityUncertain: "IDENTITY_UNCERTAIN",
  StaleBinding: "STALE_BINDING",
  WaitClosed: "WAIT_CLOSED",
  WaitActive: "WAIT_ACTIVE",
  ClaimConflict: "CLAIM_CONFLICT",
  MutualWait: "MUTUAL_WAIT",
  ThreadClosed: "THREAD_CLOSED",
  NotParticipant: "NOT_PARTICIPANT",
} as const
export type OperationCode = (typeof OperationCode)[keyof typeof OperationCode]

export class OperationError extends Error {
  readonly code: OperationCode
  /** Extra machine-readable cause for selected refusals (currently the stale tmux server). */
  readonly detail: unknown

  constructor(code: OperationCode, message: string = code, options?: ErrorOptions & { detail?: unknown }) {
    super(`${code}: ${message}`, options)
    this.name = "OperationError"
    this.code = code
    this.detail = options?.detail
  }
}

/** A saved-record write or read failure. It names the record and the reason, never a partial result. */
export const SavedRecordErrorCode = {
  NotFound: "NOT_FOUND",
  RevisionConflict: "REVISION_CONFLICT",
  Invalid: "INVALID_RECORD",
} as const
export type SavedRecordErrorCode = (typeof SavedRecordErrorCode)[keyof typeof SavedRecordErrorCode]

export class SavedRecordError extends Error {
  readonly code: SavedRecordErrorCode

  constructor(code: SavedRecordErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = "SavedRecordError"
    this.code = code
  }
}

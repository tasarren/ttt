import { NAME_RE, OWNER, OperationCode, OperationError, SHORT_ID_RE, UUID_RE } from "@ttt/core"

export function fail(code: OperationCode, message?: string, detail?: unknown): never {
  throw new OperationError(code, message, detail === undefined ? undefined : { detail })
}

export function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value) as unknown
  } catch(error) {
    throw new OperationError(OperationCode.InvalidRequest, "invalid JSON", { cause: error })
  }
}

export function parseObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(OperationCode.InvalidRequest, "expected object")
  const object = value as Record<string, unknown>
  if (Object.keys(object).some((key) => !keys.includes(key))) fail(OperationCode.UnknownField)
  if (keys.some((key) => !Object.hasOwn(object, key))) fail(OperationCode.InvalidRequest, "missing field")
  return object
}

export function text(value: unknown): string {
  if (typeof value !== "string") fail(OperationCode.InvalidRequest, "expected text")
  if (!value.isWellFormed()) fail(OperationCode.InvalidUtf8)
  return value
}

export function uuid(value: unknown): string {
  const result = text(value)
  if (!UUID_RE.test(result)) fail(OperationCode.InvalidRequest, "invalid UUID")
  return result
}

export function messageId(value: unknown): string {
  const result = text(value)
  if (!/^ttt-\d{8}-\d{6}-[0-9a-f]{8}$/.test(result)) fail(OperationCode.InvalidRequest, "invalid message ID")
  return result
}

/** A message or thread ID a caller typed: the stored `ttt-...` form or the short form. */
export function anyId(value: unknown): string {
  const result = text(value)
  return SHORT_ID_RE.test(result) ? result : messageId(result)
}

export function stamp(value: unknown): string {
  const result = text(value)
  const date = new Date(result)
  if (!/^\d{4}-/.test(result) || Number.isNaN(date.getTime()) || date.toISOString() !== result) fail(OperationCode.InvalidRequest, "invalid timestamp")
  return result
}

export function sequence(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail(OperationCode.InvalidRequest, "invalid integer")
  return value
}

export function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") fail(OperationCode.InvalidRequest, "expected boolean")
  return value
}

export function choice<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  const result = text(value)
  if (!choices.includes(result)) fail(OperationCode.InvalidRequest, "unknown variant")
  return result
}

export function nullable<T>(value: unknown, decode: (item: unknown) => T): T | null {
  return value === null ? null : decode(value)
}

export function array<T>(value: unknown, decode: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) fail(OperationCode.InvalidRequest, "expected array")
  return value.map((item: unknown) => decode(item))
}

export function unique<T>(items: T[], key: (item: T) => string): T[] {
  if (new Set(items.map(key)).size !== items.length) fail(OperationCode.InvalidRequest, "duplicate reference")
  return items
}

export function digest(value: unknown): string {
  const result = text(value)
  if (!/^[0-9a-f]{64}$/.test(result)) fail(OperationCode.InvalidRequest, "invalid digest")
  return result
}

/** An optional input key: listed only when present, so the closed-shape check still rejects anything else. */
export function optional(input: unknown, key: string): string[] {
  return typeof input === "object" && input !== null && Object.hasOwn(input, key) ? [key] : []
}

export function nameText(value: unknown): string {
  const result = text(value)
  if (!NAME_RE.test(result)) fail(OperationCode.InvalidRequest, "invalid name")
  return result
}

/** A name being given: `owner` is reserved for `ttt send owner` (any case). */
export function newNameText(value: unknown): string {
  const result = nameText(value)
  if (result.toLowerCase() === OWNER) fail(OperationCode.InvalidRequest, "owner is reserved")
  return result
}

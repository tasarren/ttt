import { z } from "zod"

import { NAME_RE, OWNER, OperationCode, OperationError, SHORT_ID_RE, UUID_RE } from "@ttt/core"

const MESSAGE_ID_RE = /^ttt-\d{8}-\d{6}-[0-9a-f]{8}$/
const DIGEST_RE = /^[0-9a-f]{64}$/
const ISO_YEAR_PREFIX_RE = /^\d{4}-/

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

function issueOperationCode(issue: z.core.$ZodIssue | undefined): OperationCode {
  if (issue === undefined) return OperationCode.InvalidRequest
  if (issue.code === "unrecognized_keys") return OperationCode.UnknownField
  if (issue.code === "custom" && issue.params !== undefined) {
    const tagged = issue.params["operationCode"]
    if (typeof tagged === "string" && Object.values(OperationCode).some((known) => known === tagged)) {
      return tagged as OperationCode
    }
  }
  return OperationCode.InvalidRequest
}

/**
 * Parse unknown input against a Zod schema and map any failure into an `OperationError`
 * while preserving exact operation codes (`UNKNOWN_FIELD`, `INVALID_UTF8`, `BODY_TOO_LARGE`, etc.).
 */
export function parseWithOperationError<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const firstIssue = result.error.issues[0]
  const code = issueOperationCode(firstIssue)
  fail(code, firstIssue?.message)
}

export const wellFormedTextSchema = z
  .string({ error: "expected text" })
  .superRefine((rawText, context) => {
    if (!rawText.isWellFormed()) {
      context.addIssue({
        code: "custom",
        message: "invalid UTF-8",
        params: { operationCode: OperationCode.InvalidUtf8 },
      })
    }
  })

export const uuidSchema = wellFormedTextSchema.refine((rawText) => UUID_RE.test(rawText), {
  message: "invalid UUID",
})

export const messageIdSchema = wellFormedTextSchema.refine((rawText) => MESSAGE_ID_RE.test(rawText), {
  message: "invalid message ID",
})

export const anyIdSchema = wellFormedTextSchema.refine(
  (rawText) => SHORT_ID_RE.test(rawText) || MESSAGE_ID_RE.test(rawText),
  { message: "invalid message ID" },
)

export const isoStampSchema = wellFormedTextSchema.refine((rawText) => {
  const parsedDate = new Date(rawText)
  return ISO_YEAR_PREFIX_RE.test(rawText) && !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString() === rawText
}, { message: "invalid timestamp" })

export const digestSchema = wellFormedTextSchema.refine((rawText) => DIGEST_RE.test(rawText), {
  message: "invalid digest",
})

export const nameSchema = wellFormedTextSchema.refine((rawText) => NAME_RE.test(rawText), {
  message: "invalid name",
})

export const newNameSchema = nameSchema.refine((rawText) => rawText.toLowerCase() !== OWNER, {
  message: "owner is reserved",
})

export function safeIntSchema(min = 0, max = Number.MAX_SAFE_INTEGER): z.ZodNumber {
  return z
    .number({ error: "invalid integer" })
    .refine((numericValue) => Number.isSafeInteger(numericValue) && numericValue >= min && numericValue <= max, {
      message: "invalid integer",
    })
}

const PlainObjectSchema = z.record(z.string(), z.unknown())

export function parseObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const parsed = PlainObjectSchema.safeParse(value)
  if (!parsed.success) fail(OperationCode.InvalidRequest, "expected object")
  const objectRecord = parsed.data
  const presentKeys = new Set(Object.keys(objectRecord))
  for (const presentKey of presentKeys) {
    if (!keys.includes(presentKey)) fail(OperationCode.UnknownField)
  }
  for (const requiredKey of keys) {
    if (!presentKeys.has(requiredKey)) fail(OperationCode.InvalidRequest, "missing field")
  }
  return objectRecord
}

export function text(value: unknown): string {
  return parseWithOperationError(wellFormedTextSchema, value)
}

export function uuid(value: unknown): string {
  return parseWithOperationError(uuidSchema, value)
}

export function messageId(value: unknown): string {
  return parseWithOperationError(messageIdSchema, value)
}

/** A message or thread ID a caller typed: the stored `ttt-...` form or the short form. */
export function anyId(value: unknown): string {
  return parseWithOperationError(anyIdSchema, value)
}

export function stamp(value: unknown): string {
  return parseWithOperationError(isoStampSchema, value)
}

export function sequence(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  return parseWithOperationError(safeIntSchema(min, max), value)
}

export function boolean(value: unknown): boolean {
  return parseWithOperationError(z.boolean({ error: "expected boolean" }), value)
}

export function choice<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  const parsedText = text(value)
  if (!choices.includes(parsedText)) fail(OperationCode.InvalidRequest, "unknown variant")
  return parsedText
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
  return parseWithOperationError(digestSchema, value)
}

/** An optional input key: listed only when present, so the closed-shape check still rejects anything else. */
export function optional(input: unknown, key: string): string[] {
  const parsed = PlainObjectSchema.safeParse(input)
  if (!parsed.success) return []
  return Object.keys(parsed.data).includes(key) ? [key] : []
}

export function nameText(value: unknown): string {
  return parseWithOperationError(nameSchema, value)
}

/** A name being given: `owner` is reserved for `ttt send owner` (any case). */
export function newNameText(value: unknown): string {
  return parseWithOperationError(newNameSchema, value)
}

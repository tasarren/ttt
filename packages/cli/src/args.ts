import { createReadStream } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import type { ParseArgsOptionsConfig } from "node:util"

import { BODY_LIMIT, MessagePriority, REQUEST_LIMIT } from "@ttt/board"

import { CliError, usageError } from "./cli-error.ts"

/** Everything after the first `--` is the message body; everything before is options and positionals. */
export function splitAtTerminator(argv: string[]): { head: string[]; body: string[] | undefined } {
  const at = argv.indexOf("--")
  return at < 0 ? { head: argv, body: undefined } : { head: argv.slice(0, at), body: argv.slice(at + 1) }
}

export interface Parsed<O extends ParseArgsOptionsConfig> {
  values: ReturnType<typeof parseArgs<{ options: O; strict: true; allowPositionals: true }>>["values"]
  positionals: string[]
}

/** `node:util` parseArgs with unknown options and missing values turned into exit-2 usage errors. */
export function parseCommandArgs<O extends ParseArgsOptionsConfig>(argv: string[], options: O): Parsed<O> {
  try {
    const { values, positionals } = parseArgs({ args: argv, options, strict: true, allowPositionals: true })
    return { values, positionals }
  } catch(error) {
    throw usageError(error instanceof Error ? error.message.replace(/\.\s*To specify.*$/s, "") : String(error))
  }
}

export const MESSAGE_OPTIONS = {
  "no-reply": { type: "boolean", default: false },
  urgent: { type: "boolean", default: false },
  replace: { type: "string" },
  file: { type: "string" },
  subject: { type: "string" },
  ttl: { type: "string" },
  wait: { type: "boolean", default: false },
  timeout: { type: "string" },
} as const satisfies ParseArgsOptionsConfig

export interface MessagePayload {
  body: string
  replyExpected: boolean
  priority: MessagePriority
  replaceKey?: string
  subject?: string
  ttlMs?: number
}

/** Upper bound for `--ttl` (30 days, in seconds). */
export const MAX_TTL_SECONDS = 2_592_000

/** Body precedence: words after `--`, else `--file PATH`, else stdin. */
export async function readMessagePayload(
  values: Parsed<typeof MESSAGE_OPTIONS>["values"],
  bodyWords: string[] | undefined,
  stdin: NodeJS.ReadableStream = process.stdin,
): Promise<MessagePayload> {
  let body: string
  if (values.file !== undefined) {
    if (bodyWords && bodyWords.length > 0) throw usageError("cannot combine --file with an inline message")
    try {
      body = await readStream(createReadStream(resolve(values.file)))
    } catch(error) {
      if (error instanceof CliError) throw error
      throw new CliError(`cannot read message file ${values.file}: ${error instanceof Error ? error.message : String(error)}`, 2)
    }
  } else if (bodyWords && bodyWords.length > 0) {
    body = bodyWords.join(" ")
  } else {
    body = await readStream(stdin)
  }
  body = body.trimEnd()
  if (!body.trim()) throw usageError("message cannot be empty")
  // DEC-111: checked before any envelope is written; the daemon repeats the check.
  if (Buffer.byteLength(body) > BODY_LIMIT) throw new CliError(`message body exceeds ${String(BODY_LIMIT)} bytes; send a file path instead`, 2)
  if (values.replace !== undefined && !values.replace.trim()) throw usageError("--replace key cannot be empty")
  if (values.subject !== undefined && !values.subject.trim()) throw usageError("--subject cannot be empty")
  let ttlMs: number | undefined
  if (values.ttl !== undefined) {
    const seconds = Number(values.ttl)
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TTL_SECONDS) {
      throw usageError(`--ttl must be an integer between 1 and ${MAX_TTL_SECONDS} seconds`)
    }
    ttlMs = seconds * 1_000
  }

  return {
    body,
    replyExpected: !values["no-reply"],
    priority: values.urgent ? MessagePriority.Urgent : MessagePriority.Normal,
    ...(values.replace ? { replaceKey: values.replace } : {}),
    ...(values.subject ? { subject: values.subject } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  }
}

/**
 * Capture stdin or a file once, with fatal UTF-8 decoding, before any envelope is published.
 * ponytail: the raw capture stops at the request-frame bound, so a valid body followed by more than ~5 MiB
 * of trailing whitespace is refused rather than trimmed; such input cannot be a deliberate message.
 */
async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    size += bytes.length
    if (size > REQUEST_LIMIT) throw new CliError(`message input exceeds ${String(BODY_LIMIT)} bytes; send a file path instead`, 2)
    chunks.push(bytes)
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
  } catch {
    throw new CliError("message input is not valid UTF-8", 2)
  }
}

export function boundedInt(raw: string | undefined, name: string, fallback: number, max: number): number {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) throw usageError(`${name} must be an integer between 1 and ${max}`)
  return value
}

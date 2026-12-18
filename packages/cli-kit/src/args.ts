import { createReadStream } from "node:fs"
import { resolve } from "node:path"
import type { Command } from "commander"

import { BODY_LIMIT, CliError, MessagePriority, REQUEST_LIMIT, errorMessage, usageError } from "@ttt/core"

/** Options every message-sending command accepts; `--fyi` marks a message as FYI-only (no reply expected). */
export interface MessageOptions {
  fyi?: boolean
  urgent?: boolean
  file?: string
  ttl?: string
  wait?: boolean
  timeout?: string
}

/** Adds the shared message options to COMMAND. */
export function withMessageOptions(command: Command): Command {
  return command
    .option("--fyi", "for your information only; does not wake an idle chat")
    .option("--urgent", "notify the target now")
    .option("--file <path>", "read the message body from PATH")
    .option("--ttl <seconds>", "unread receipts lapse after SECONDS")
    .option("--wait", "block until the recipient replies")
    .option("--timeout <seconds>", "how long --wait blocks")
}

export interface MessagePayload {
  body: string
  replyExpected: boolean
  priority: MessagePriority
  ttlMs?: number
}

/** Upper bound for `--ttl` (30 days, in seconds). */
const MAX_TTL_SECONDS = 2_592_000

/** Body precedence: words after `--`, else `--file PATH`, else stdin. */
export async function readMessagePayload(
  values: MessageOptions,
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
      throw new CliError(`cannot read message file ${values.file}: ${errorMessage(error)}`, 2)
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
    replyExpected: values.fyi !== true,
    priority: values.urgent ? MessagePriority.Urgent : MessagePriority.Normal,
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

import { ThreadFilterState } from "@ttt/board"
import type { ThreadListItemV1, ThreadsDataV1 } from "@ttt/board"

import { boundedInt, parseCommandArgs } from "../args.ts"
import { usageError } from "../cli-error.ts"
import type { Handler } from "../context.ts"
import { actorOf, query } from "../context.ts"
import { shortStamp } from "./inbox.ts"
import { ensureRegistered } from "./messages.ts"

const THREADS_OPTIONS = {
  session: { type: "string" },
  state: { type: "string" },
  with: { type: "string" },
  op: { type: "string" },
  max: { type: "string" },
  json: { type: "boolean", default: false },
} as const

export const threads: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, THREADS_OPTIONS)
  if (positionals.length > 0) throw usageError("threads takes no positional arguments")
  const states = Object.values(ThreadFilterState)
  if (values.state !== undefined && !states.includes(values.state as ThreadFilterState)) {
    throw usageError("--state must be open, closed, or stale")
  }
  const max = boundedInt(values.max, "--max", ctx.settings.readMax, 1_000)
  await ensureRegistered(ctx)
  const data = await query<ThreadsDataV1>(ctx, { op: "threads", input: {
    actor: await actorOf(ctx),
    session: values.session ?? ctx.session,
    state: (values.state as ThreadFilterState | undefined) ?? null,
    participant: values.with ?? null,
    poster: values.op ?? null,
    max,
    staleMinutes: ctx.settings.staleMinutes,
  } })
  process.stdout.write(`${values.json ? JSON.stringify(data) : formatThreads(data)}\n`)
}

export function formatThreads(data: ThreadsDataV1): string {
  if (data.threads.length === 0) return `ttt: no threads in ${data.session}.`
  const lines = [`ttt: ${count(data.threads.length, "thread")} in ${data.session}`]
  data.threads.forEach((thread, index) => {
    lines.push(`[${index + 1}/${data.threads.length}] ${threadLine(thread)}`)
    const tags = [
      count(thread.messages, "message"),
      `last ${shortStamp(thread.lastActivityAt)}`,
      ...(thread.unread > 0 ? [`unread ${thread.unread}`] : []),
      ...(thread.rootSender === null ? [] : [`op ${thread.rootSender.teammate}`]),
    ]
    lines.push(`  ${tags.join(", ")}`)
    lines.push(`  participants: ${thread.participants.map((participant) => participant.teammate).join(", ")}${thread.participantsTruncated ? ", …" : ""}`)
  })
  if (data.remaining > 0) lines.push(`${count(data.remaining, "more thread")}.`)
  return lines.join("\n")
}

function threadLine(thread: ThreadListItemV1): string {
  const state = thread.state === "closed" ? "closed" : thread.stale ? "stale" : "open"
  const title = thread.subject ?? (thread.fallback === null ? "untitled" : `untitled: ${thread.fallback}${thread.fallbackTruncated ? "…" : ""}`)
  return `${thread.threadId} ${state} ${title}`
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`
}

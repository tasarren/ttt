import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { directory, type Handler } from "../context.ts"
import { actorInput, auditOf, dispatch } from "./messages.ts"
import { registrationOf } from "../context.ts"

const CANCEL_OPTIONS = { replace: { type: "string" } } as const

interface CancelItem { messageId: string; recipientId: string; state: string; changed: boolean }

/** `ttt cancel MESSAGE_ID...` or `ttt cancel --replace KEY`: retract unread messages you sent. */
export const cancel: Handler = async(argv, ctx) => {
  const { values, positionals } = parseCommandArgs(argv, CANCEL_OPTIONS)
  const key = values.replace
  if (key !== undefined && key.trim() === "") throw usageError("--replace key cannot be empty")
  if (key !== undefined && positionals.length > 0) throw usageError("--replace cannot be combined with message ids")
  if (key === undefined && positionals.length === 0) throw usageError("usage: ttt cancel MESSAGE_ID... | ttt cancel --replace KEY")

  const selection = key === undefined ? { kind: "ids" as const, messageIds: positionals } : { kind: "replace" as const, replaceKey: key }
  const items: CancelItem[] = []
  const executed: Awaited<ReturnType<typeof dispatch>>[] = []
  let previousRequestId: string | null = null
  for (;;) {
    const input = { actor: await actorInput(ctx), selection, audit: auditOf(ctx), previousRequestId }
    const call = await dispatch(ctx, "cancel", input, registrationOf(ctx))
    executed.push(call)
    const data = (call.outcome.result as { data: { items: CancelItem[]; cursor: unknown } }).data
    items.push(...data.items)
    if (data.cursor === null) break
    previousRequestId = call.request.requestId
  }

  const changed = items.filter((item) => item.changed)
  const found = await directory(ctx).catch(() => ctx.directory)
  const names = new Map((found?.teammates ?? []).map((teammate) => [teammate.id, teammate.name]))
  for (const messageId of [...new Set(changed.map((item) => item.messageId))]) {
    const recipients = changed.filter((item) => item.messageId === messageId).map((item) => names.get(item.recipientId) ?? item.recipientId)
    const skipped = items.filter((item) => item.messageId === messageId && !item.changed)
    const still = skipped.length > 0 ? ` (still: ${skipped.map((item) => `${names.get(item.recipientId) ?? item.recipientId} ${item.state}`).join(", ")})` : ""
    process.stdout.write(`cancelled ${messageId} -> ${recipients.join(", ")}${still}\n`)
  }
  await Promise.all(executed.map((item) => item.complete()))
  if (changed.length > 0) return
  if (key !== undefined) throw new CliError(`nothing pending for replace key ${key} (already read or acked)`)
  throw new CliError(positionals.map((id) => `${id}: nothing to cancel (${describe(items.filter((item) => item.messageId === id))})`).join("; "))
}

function describe(items: CancelItem[]): string {
  return items.map((item) => `${item.recipientId} is ${item.state}`).join(", ")
}

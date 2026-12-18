import { cliCommand } from "@ttt/cli-kit"
import { CliError } from "@ttt/core"
import type { Command } from "commander"

import { directory } from "../cli-context.ts"
import type { CliContext, CliScopes } from "../cli-context.ts"
import { registrationOf } from "../request-builder.ts"
import { queryStatus } from "./inbox.ts"
import { actorInput, auditOf, dispatch } from "./messages.ts"
import { COMMAND_USAGE } from "./usage.ts"

interface CancelItem { messageId: string; recipientId: string; state: string; changed: boolean }

/** `ttt cancel MESSAGE_ID...`: retract unread messages you sent. Takes short (`T20261217-4.3`) or stored IDs. */
export function cancelCommand(scopes: CliScopes): Command {
  return cliCommand("cancel", COMMAND_USAGE.cancel, "retract your unread messages")
    .argument("<ids...>")
    .action(async(messageIds: string[]) => {
      await scopes.caller((ctx) => cancel(ctx, messageIds))
    })
}

async function cancel(ctx: CliContext, positionals: string[]): Promise<void> {
  const selection = { kind: "ids" as const, messageIds: positionals }
  const items: CancelItem[] = []
  const executed: Awaited<ReturnType<typeof dispatch>>[] = []
  let previousRequestId: string | null = null
  for (;;) {
    const input = { actor: actorInput(ctx), selection, audit: auditOf(ctx), previousRequestId }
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
  const shortIds = new Map<string, string>()
  for (const id of new Set(changed.map((item) => item.messageId))) shortIds.set(id, (await queryStatus(ctx, id)).message.ref ?? id)
  for (const messageId of [...new Set(changed.map((item) => item.messageId))]) {
    const recipients = changed.filter((item) => item.messageId === messageId).map((item) => names.get(item.recipientId) ?? item.recipientId)
    const skipped = items.filter((item) => item.messageId === messageId && !item.changed)
    const still = skipped.length > 0 ? ` (still: ${skipped.map((item) => `${names.get(item.recipientId) ?? item.recipientId} ${item.state}`).join(", ")})` : ""
    process.stdout.write(`cancelled ${shortIds.get(messageId) ?? messageId} -> ${recipients.join(", ")}${still}\n`)
  }
  await Promise.all(executed.map((item) => item.complete()))
  if (changed.length > 0) return
  throw new CliError(positionals.map((id) => `${id}: nothing to cancel (${describe(items.filter((item) => item.messageId === id))})`).join("; "))
}

function describe(items: CancelItem[]): string {
  return items.map((item) => `${item.recipientId} is ${item.state}`).join(", ")
}

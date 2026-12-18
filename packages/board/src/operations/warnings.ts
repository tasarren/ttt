import { sql } from "drizzle-orm"
import type { BoardTransaction } from "../database.ts"
import { BULK_LIMIT } from "./boundary.ts"
import type { ActorRef, IdentityViewV1 } from "./boundary.ts"
import { eligibleReceipt } from "./notices.ts"
import { identity } from "./views.ts"

/** `messageId`: the short ID (`T20261217-4.3`) when the message has one, else the stored ID. */
export type WakeWarning = { messageId: string; recipient: IdentityViewV1 }
export type WakeWarningsInput = { actor: ActorRef; warnSeconds: number; bindingId: string | null; maxBytes: number | null }

/** The one REQ-39 line for `warning`; a recipient in another session is named SESSION:NAME. */
export function wakeWarningLine(actor: ActorRef, { messageId, recipient }: WakeWarning): string {
  const name = recipient.sessionId === actor.sessionId ? recipient.teammate : `${recipient.session}:${recipient.teammate}`
  return `ttt: could not wake ${name} for ${messageId}; it waits for ${name}'s next prompt\n`
}

/**
 * REQ-39: the actor's unread messages that no route or paste woke within `warnSeconds`. FYI mail never wakes by
 * itself, so it never warns. Marks each receipt's
 * `wake_warned_at` in the same transaction, so a message and recipient appear in one result only. Only the leading
 * lines that fit `maxBytes` are marked; the rest wait for a later call. A `bindingId` that is no longer the actor's
 * active binding (a replaced chat or pane) marks nothing.
 */
export function wakeWarnings(tx: BoardTransaction, { actor, warnSeconds, bindingId, maxBytes }: WakeWarningsInput, now: string): WakeWarning[] {
  if (bindingId !== null && tx.get(sql`select 1 from runtime_bindings where id=${bindingId} and teammate_id=${actor.teammateId} and active=1`) === undefined) return []
  const cutoff = new Date(Date.parse(now) - warnSeconds * 1000).toISOString()
  const rows = tx.all<{ message_id: string; ref: string | null; recipient_id: string; session_id: string }>(sql`select r.message_id,
    h.ref || '.' || m.thread_seq as ref, r.recipient_id, t.session_id
    from receipts r join messages m on m.id=r.message_id join threads h on h.id=m.thread_id join teammates t on t.id=r.recipient_id
    where m.sender_id=${actor.teammateId} and ${eligibleReceipt(sql`r.recipient_id`, now)} and r.recipient_id<>${actor.teammateId}
      and r.notified_at is null and r.wake_warned_at is null and r.enqueued_at<=${cutoff} and (m.reply_expected=1 or m.priority='urgent')
    order by m.store_seq, t.name_key limit ${BULK_LIMIT}`)
  const shown: WakeWarning[] = []
  let bytes = 0
  for (const row of rows) {
    // The short ID when the message has one; the board keys the mark by the stored ID.
    const warning = { messageId: row.ref ?? row.message_id, recipient: identity(tx, { sessionId: row.session_id, teammateId: row.recipient_id }) }
    bytes += Buffer.byteLength(wakeWarningLine(actor, warning))
    if (maxBytes !== null && bytes > maxBytes) break
    tx.run(sql`update receipts set wake_warned_at=${now} where message_id=${row.message_id} and recipient_id=${row.recipient_id}`)
    shown.push(warning)
  }
  return shown
}

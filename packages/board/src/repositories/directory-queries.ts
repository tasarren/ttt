import { and, asc, count, desc, eq, gt, ne } from "drizzle-orm"

import { QueryOp, RuntimeBindingKind } from "@ttt/core"
import type { ObservedResultV1, QueryV1 } from "@ttt/core"
import { messages, receipts, runtimeBindings, sequence, sessions, stamp, teammates } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ResultCodec } from "../mailbox/result-codec.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { ViewBuilder } from "./view-builder.ts"

const codec = new ResultCodec()

/** Read-only identity and binding directory queries: `directory` and `last-chat`. */
export class DirectoryQueries {
  private readonly tx: BoardTransaction
  private readonly views: ViewBuilder

  constructor(tx: BoardTransaction) {
    this.tx = tx
    this.views = new ViewBuilder(tx)
  }

  directory(query: Extract<QueryV1, { op: typeof QueryOp.Directory }>, now: string): ObservedResultV1 {
    stamp(now)
    const sessionKey = query.input.session === null ? null : query.input.session.toLowerCase()

    const sessionRows = this.tx
      .select({ id: sessions.id, name: sessions.name, key: sessions.nameKey })
      .from(sessions)
      .where(sessionKey === null ? undefined : eq(sessions.nameKey, sessionKey))
      .orderBy(asc(sessions.nameKey))
      .all()

    const teammateRows = sessionKey === null
      ? this.tx
        .select({
          id: teammates.id,
          sessionId: teammates.sessionId,
          name: teammates.name,
          key: teammates.nameKey,
          origin: teammates.origin,
          previousName: teammates.previousName,
          leftAt: teammates.leftAt,
        })
        .from(teammates)
        .orderBy(asc(teammates.sessionId), asc(teammates.nameKey))
        .all()
      : this.tx
        .select({
          id: teammates.id,
          sessionId: teammates.sessionId,
          name: teammates.name,
          key: teammates.nameKey,
          origin: teammates.origin,
          previousName: teammates.previousName,
          leftAt: teammates.leftAt,
        })
        .from(teammates)
        .innerJoin(sessions, eq(sessions.id, teammates.sessionId))
        .where(eq(sessions.nameKey, sessionKey))
        .orderBy(asc(teammates.nameKey))
        .all()

    const allowedIds = new Set(teammateRows.map((teammate) => teammate.id))
    const bindingRows = this.tx
      .select({
        id: runtimeBindings.id,
        teammateId: runtimeBindings.teammateId,
        kind: runtimeBindings.kind,
        descriptor: runtimeBindings.descriptor,
      })
      .from(runtimeBindings)
      .where(eq(runtimeBindings.active, true))
      .orderBy(asc(runtimeBindings.teammateId))
      .all()
      .filter((binding) => allowedIds.has(binding.teammateId))

    const unreadRows = this.tx
      .select({ teammateId: receipts.recipientId, total: count() })
      .from(receipts)
      .innerJoin(messages, eq(messages.id, receipts.messageId))
      .where(NoticeRepository.eligibleReceipt(null, now))
      .groupBy(receipts.recipientId)
      .all()
      .filter((row) => allowedIds.has(row.teammateId))

    const output: ObservedResultV1 = {
      queryVersion: 1,
      op: QueryOp.Directory,
      kind: "snapshot",
      data: {
        sessions: sessionRows,
        teammates: teammateRows.map((teammate) => ({
          id: teammate.id,
          sessionId: teammate.sessionId,
          name: teammate.name,
          key: teammate.key,
          origin: teammate.origin,
          previousName: teammate.previousName,
          left: teammate.leftAt !== null,
        })),
        bindings: bindingRows,
        unread: unreadRows.map((row) => ({ teammateId: row.teammateId, count: sequence(row.total) })),
      },
    }
    codec.requireFit(output, query.incarnation, null)
    return output
  }

  /** The newest binding of one chat, so a resumed chat can rejoin the teammate it had. */
  lastChat(query: Extract<QueryV1, { op: typeof QueryOp.LastChat }>): ObservedResultV1 {
    const newest = this.tx
      .select({
        teammateId: runtimeBindings.teammateId,
        sessionId: teammates.sessionId,
        active: runtimeBindings.active,
        createdAt: runtimeBindings.createdAt,
        leftAt: teammates.leftAt,
      })
      .from(runtimeBindings)
      .innerJoin(teammates, eq(teammates.id, runtimeBindings.teammateId))
      .where(and(
        eq(runtimeBindings.kind, query.input.kind),
        eq(runtimeBindings.descriptor, query.input.descriptor),
      ))
      .orderBy(desc(runtimeBindings.active), desc(runtimeBindings.createdAt))
      .limit(1)
      .get()

    let matched = newest
    if (matched !== undefined && !matched.active) {
      const newerChatBinding = matched.leftAt !== null
        ? { id: "left" }
        : this.tx
          .select({ id: runtimeBindings.id })
          .from(runtimeBindings)
          .where(and(
            eq(runtimeBindings.teammateId, matched.teammateId),
            ne(runtimeBindings.kind, RuntimeBindingKind.Tmux),
            gt(runtimeBindings.createdAt, matched.createdAt),
          ))
          .limit(1)
          .get()
      if (newerChatBinding !== undefined) matched = undefined
    }

    const output: ObservedResultV1 = {
      queryVersion: 1,
      op: QueryOp.LastChat,
      kind: "snapshot",
      data: {
        teammate: matched === undefined ? null : this.views.identity({ sessionId: matched.sessionId, teammateId: matched.teammateId }),
        active: matched?.active ?? false,
      },
    }
    codec.requireFit(output, query.incarnation, null)
    return output
  }
}

import { QueryOp } from "@ttt/core"
import type { ObservedResultV1, QueryV1 } from "@ttt/core"
import { stamp } from "@ttt/engine"
import type { BoardTransaction } from "@ttt/engine"

import { ResultCodec } from "../mailbox/result-codec.ts"
import { DirectoryQueries } from "./directory-queries.ts"
import { MailboxQueries } from "./mailbox-queries.ts"
import { NoticeRepository } from "./notice-repository.ts"
import { QueryCodec } from "./query-codec.ts"
import { ThreadRepository } from "./thread-repository.ts"
import { ViewBuilder } from "./view-builder.ts"
import { WaitRepository } from "./wait-repository.ts"
import type { WaitContext } from "./wait-repository.ts"

const resultCodec = new ResultCodec()
const queryCodec = new QueryCodec()

/** Read-only board query router dispatching across mailbox, directory, thread, and notice query owners. */
export class QueryRepository {
  private readonly tx: BoardTransaction

  constructor(tx: BoardTransaction) {
    this.tx = tx
  }

  /** A query frame; malformed input refuses as an `OperationError`. */
  static parse(value: unknown): QueryV1 {
    return queryCodec.parse(value)
  }

  /** Closed decoding of an observed result for the query that requested it; reuses the retained view decoders. */
  static decode(value: unknown, query: QueryV1): ObservedResultV1 {
    return queryCodec.decode(value, query)
  }

  snapshot(query: QueryV1, now: string, context: WaitContext | null = null): ObservedResultV1 {
    stamp(now)
    switch (query.op) {
      case QueryOp.Peek:
        return new MailboxQueries(this.tx).peek(query, now)
      case QueryOp.Inbox:
        return new MailboxQueries(this.tx).inbox(query, now)
      case QueryOp.Status:
        return new MailboxQueries(this.tx).status(query)
      case QueryOp.Thread:
        return new MailboxQueries(this.tx).thread(query)
      case QueryOp.Threads: {
        const input = query.input
        const actor = new ViewBuilder(this.tx).identity(input.actor)
        const data = new ThreadRepository(this.tx).list(
          {
            actorId: actor.teammateId,
            session: input.session,
            state: input.state,
            participant: input.participant,
            poster: input.poster,
            max: input.max,
            staleMinutes: input.staleMinutes,
          },
          now,
          (candidate) => resultCodec.fits({ queryVersion: 1, op: QueryOp.Threads, kind: "snapshot", data: candidate }, query.incarnation, null),
        )
        const output: ObservedResultV1 = { queryVersion: 1, op: QueryOp.Threads, kind: "snapshot", data }
        resultCodec.requireFit(output, query.incarnation, null)
        return output
      }
      case QueryOp.Notices: {
        const data = new NoticeRepository(this.tx).notices(query.input, now, WaitRepository.required(context))
        const output: ObservedResultV1 = { queryVersion: 1, op: query.op, kind: "snapshot", data }
        resultCodec.requireFit(output, query.incarnation, null)
        return output
      }
      case QueryOp.Directory:
        return new DirectoryQueries(this.tx).directory(query, now)
      case QueryOp.LastChat:
        return new DirectoryQueries(this.tx).lastChat(query)
    }
  }
}

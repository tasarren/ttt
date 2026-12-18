import { stamp } from "@ttt/engine"
import type { BoardDatabase } from "@ttt/engine"
import type { ActorRef, RegistrationClaimV1 } from "@ttt/core"

import { MailboxScheduler } from "./mailbox/mailbox-scheduler.ts"
import { IdentityRepository } from "./repositories/identity-repository.ts"
import { LayoutRepository } from "./repositories/layout-repository.ts"

/** The `@ttt/board` root: the mailbox scheduler and saved records over one store connection. */
export class Board {
  readonly mailbox: MailboxScheduler
  readonly records: LayoutRepository
  private readonly db: BoardDatabase

  constructor(db: BoardDatabase, options: { configRevision: string }) {
    this.db = db
    this.mailbox = new MailboxScheduler(db, options)
    this.records = new LayoutRepository(db)
  }

  /** Resolves the claim's verified seat or creates its teammate. */
  register(claim: RegistrationClaimV1, now: string = new Date().toISOString()): ActorRef {
    const time = stamp(now)
    return this.db.write((tx) => {
      const resolved = new IdentityRepository(tx).resolve(claim, time, true)
      if (resolved === null) throw new Error("registration unexpectedly unresolved")
      return { value: resolved.actor, changed: resolved.created }
    })
  }

  /** The claim's current identity, or null; never writes. */
  resolve(claim: RegistrationClaimV1): ActorRef | null {
    return this.db.read((tx) => new IdentityRepository(tx).find(claim))
  }
}

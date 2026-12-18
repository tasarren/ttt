import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sql } from "drizzle-orm"
import type { TestContext } from "vitest"

import type { ActorRef } from "@ttt/core"
import { EngineStore } from "@ttt/engine"
import type { BoardDatabase } from "@ttt/engine"

export const CONFIG = "a".repeat(64)

/** A scratch store; every handle `open` returns closes and the folder goes when the test finishes. */
export async function scratchStore(t: TestContext, prefix: string): Promise<{ db: BoardDatabase; open: () => BoardDatabase }> {
  const scratch = fileURLToPath(new URL("../../../tmp/", import.meta.url))
  await mkdir(scratch, { recursive: true })
  const home = await mkdtemp(join(scratch, `ttt-${prefix}-`))
  const handles: BoardDatabase[] = []
  t.onTestFinished(async() => { for (const db of handles) db.close(); await rm(home, { recursive: true, force: true }) })
  const open = (): BoardDatabase => { const db = new EngineStore(join(home, "ttt.sqlite")).openWriter(); handles.push(db); return db }
  return { db: open(), open }
}

/** Inserts each session once and each named teammate in it. */
export function seed(db: BoardDatabase, at: string, sessions: Record<string, string>, teammates: (readonly [ActorRef, string])[]): void {
  db.write((tx) => {
    for (const [id, name] of Object.entries(sessions)) tx.run(sql`insert into sessions values (${id},${name},${name.toLowerCase()},${at})`)
    for (const [actor, name] of teammates) tx.run(sql`insert into teammates (id, session_id, name, name_key, origin, created_at) values (${actor.teammateId},${actor.sessionId},${name},${name.toLowerCase()},'tmux',${at})`)
    return { value: undefined, changed: true }
  })
}

export const head = (db: BoardDatabase) => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation: db.incarnation, configRevision: CONFIG, caller: { mode: "explicit" } } as const)

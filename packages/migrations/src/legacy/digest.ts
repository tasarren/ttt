import { createHash } from "node:crypto"

import { canonicalJson } from "@ttt/board"

import { scanBoards } from "./scan.ts"
import type { LegacyScan } from "./scan.ts"

/** Digest of the source names, entries and mailbox membership, exactly as the ledger records it. */
export function sourceManifest(scan: LegacyScan): string {
  return canonicalJson({ files: scan.entries, sessions: scan.sessions.map(({ name, mailboxes }) => ({ name, mailboxes })) })
}

export function digestOf(manifest: string): string {
  return createHash("sha256").update(manifest).digest("hex")
}

/** Current source digest for one boards tree; callers compare it with the committed ledger. */
export function legacySourceDigest(boardsRoot: string): { digest: string; scan: LegacyScan } {
  const scan = scanBoards(boardsRoot)
  return { digest: digestOf(sourceManifest(scan)), scan }
}

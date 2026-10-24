import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { drizzle } from "drizzle-orm/node-sqlite"
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite"
import { importLedger, mailboxSequences, messageRecipients, messages, receipts, sessions, storeMeta, teammates, threads } from "./schema.ts"
import { canonicalJson, stamp } from "./operations/boundary.ts"

// Store initialization and version authority: .orchestrator/plans/v0.2.1/SPEC.md#exact-m01-declarations.

export const SCHEMA_VERSION = 1
export const READER_VERSION = 1
/** SHA-256 of the one generated migration.sql; regenerating the migration changes it. */
export const SCHEMA_DIGEST = "0dc84c73f27fe28947344e2fe687edc6f45be2acfbb379f4bcd95bcdd313b0db"
const BUSY_TIMEOUT_MS = 5000

export const StoreErrorCode = {
  Newer: "STORE_NEWER",
  Unknown: "STORE_UNKNOWN",
} as const
export type StoreErrorCode = (typeof StoreErrorCode)[keyof typeof StoreErrorCode]

export class StoreError extends Error {
  readonly code: StoreErrorCode

  constructor(code: StoreErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options)
    this.name = "StoreError"
    this.code = code
  }
}

type Orm = NodeSQLiteDatabase
/** A Drizzle transaction. Callbacks must not keep or use it after they return. */
export type BoardTransaction = Parameters<Parameters<Orm["transaction"]>[0]>[0]
type Executor = Orm | BoardTransaction

/**
 * Validates the packaged migration once per process, before the first open touches a store.
 * Importing this module touches no file.
 */
let initialSql: string[] | undefined
function migrationStatements(): string[] {
  if (initialSql !== undefined) return initialSql
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) })
  const [initial] = migrations
  if (initial === undefined || migrations.length !== 1) {
    throw new Error(`expected exactly one packaged migration, found ${String(migrations.length)}`)
  }
  if (initial.hash !== SCHEMA_DIGEST) {
    throw new Error(`packaged migration digest ${initial.hash} does not match ${SCHEMA_DIGEST}`)
  }
  initialSql = initial.sql.map((statement) => statement.trim()).filter((statement) => statement !== "")
  return initialSql
}

/**
 * `fresh` when the file holds no schema object; otherwise the compatible store's incarnation.
 * Reads only, so a refused store keeps its contents and journal mode.
 */
function classify(db: Executor): { fresh: true } | { fresh: false; incarnation: string } {
  let names: unknown[]
  try {
    names = db.all(sql`select name from sqlite_master where name not like 'sqlite_%'`, "arrays").map((row) => row[0])
  } catch(error) {
    throw new StoreError(StoreErrorCode.Unknown, "file is not a readable TTT store", { cause: error })
  }
  if (names.length === 0) return { fresh: true }
  if (!names.includes("store_meta")) throw new StoreError(StoreErrorCode.Unknown, "store has tables but no store_meta")
  let rows: Record<string, unknown>[]
  try {
    rows = db.all(sql`select * from ${storeMeta}`)
  } catch(error) {
    throw new StoreError(StoreErrorCode.Unknown, "store_meta is not readable", { cause: error })
  }
  const [meta] = rows
  if (meta === undefined || rows.length !== 1) throw new StoreError(StoreErrorCode.Unknown, "store_meta must hold one row")
  // Versions first: a newer schema may add metadata columns and must still report STORE_NEWER.
  const version = meta["schema_version"]
  const minReader = meta["min_reader_version"]
  if (!positive(version) || !positive(minReader)) {
    throw new StoreError(StoreErrorCode.Unknown, "store_meta versions must be positive integers")
  }
  if (version > SCHEMA_VERSION || minReader > READER_VERSION) {
    throw new StoreError(StoreErrorCode.Newer, `schema ${String(version)} needs reader ${String(minReader)}; this TTT reads ${String(READER_VERSION)}`)
  }
  const keys = Object.keys(meta).sort().join(",")
  if (keys !== META_COLUMNS) throw new StoreError(StoreErrorCode.Unknown, `store_meta columns ${keys} are not this TTT's`)
  const incarnation = meta["incarnation"]
  const createdAt = meta["created_at"]
  const writeCount = meta["write_count"]
  if (version !== SCHEMA_VERSION || meta["schema_digest"] !== SCHEMA_DIGEST || meta["id"] !== 1
    || typeof incarnation !== "string" || !UUID_RE.test(incarnation)
    || typeof createdAt !== "string" || !isStamp(createdAt)
    || !(writeCount === 0 || positive(writeCount))) {
    throw new StoreError(StoreErrorCode.Unknown, `schema ${String(version)} metadata is not this TTT's schema`)
  }
  return { fresh: false, incarnation }
}

const META_COLUMNS = "created_at,id,incarnation,min_reader_version,schema_digest,schema_version,write_count"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function isStamp(value: string): boolean {
  const time = new Date(value)
  return !Number.isNaN(time.getTime()) && time.toISOString() === value
}

/**
 * Valid only while the caller holds the home's ownership lock, so no other TTT process writes.
 * Without a `-wal` or `-journal` file the main file holds every commit, so an immutable open reads it
 * without creating sidecars. Otherwise SQLite's normal read-only path runs: it reuses WAL sidecars and
 * fails on a hot rollback journal, which `classify` reports as `STORE_UNKNOWN` instead of guessing.
 */
function probe(path: string): boolean {
  if (!existsSync(path)) return true
  const location = pathToFileURL(path)
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-journal`)) location.searchParams.set("immutable", "1")
  const client = new DatabaseSync(location, { readOnly: true })
  try {
    return classify(drizzle({ client })).fresh
  } finally {
    client.close()
  }
}

function connect(path: string, readOnly: boolean): { client: DatabaseSync; orm: Orm } {
  const client = new DatabaseSync(path, { readOnly })
  try {
    const orm = drizzle({ client })
    orm.run(sql`pragma foreign_keys = ON`)
    orm.run(sql.raw(`pragma busy_timeout = ${String(BUSY_TIMEOUT_MS)}`))
    if (readOnly) orm.run(sql`pragma query_only = ON`)
    return { client, orm }
  } catch(error) {
    client.close()
    throw error
  }
}

/** Result of a write callback. `changed` reports whether the operation committed a new durable change. */
export interface WriteResult<T> {
  value: T
  changed: boolean
}

/** Callbacks run inside a synchronous SQLite transaction; a promise would outlive its commit. */
type Sync<T> = T extends PromiseLike<unknown> ? never : T

/** One held SQLite connection. Writers count each committed durable change in `store_meta.write_count`. */
export class BoardDatabase {
  readonly incarnation: string
  private readonly client: DatabaseSync
  private readonly orm: Orm
  private readonly writable: boolean
  private abandoned = false

  constructor(client: DatabaseSync, orm: Orm, incarnation: string, writable: boolean) {
    this.client = client
    this.orm = orm
    this.incarnation = incarnation
    this.writable = writable
  }

  /**
   * Runs one immediate transaction. A throw rolls everything back. The operation decides `changed`;
   * when true, `write_count` grows by one in the same transaction. Replay and rejection report false.
   */
  write<T>(change: (tx: BoardTransaction) => Sync<WriteResult<T>>): T {
    if (!this.writable) throw new Error("reader connection cannot write")
    return this.transaction("immediate", (tx) => {
      const result = this.synchronous(change(tx))
      if (result.changed) {
        const counted = tx.get(sql`update ${storeMeta} set write_count = write_count + 1
          where id = 1 and write_count < ${Number.MAX_SAFE_INTEGER} returning write_count`)
        if (counted === undefined) throw new Error("store_meta.write_count reached its safe integer limit")
      }
      return result.value
    })
  }

  /** Runs observations in one deferred transaction with `query_only` on, so they share one snapshot. */
  read<T>(query: (tx: BoardTransaction) => Sync<T>): T {
    const observe = (tx: BoardTransaction): T => this.synchronous(query(tx))
    if (!this.writable) return this.transaction("deferred", observe)
    // Restore the previous value: a caught nested read must not lift an outer read's guard.
    const previous = this.orm.get<{ query_only: number }>(sql`pragma query_only`)?.query_only
    this.orm.run(sql`pragma query_only = ON`)
    try {
      return this.transaction("deferred", observe)
    } finally {
      if (this.client.isOpen && previous !== 1) this.orm.run(sql`pragma query_only = OFF`)
    }
  }

  close(): void {
    if (this.client.isOpen) this.client.close()
  }

  /**
   * A callback that returns a thenable is rolled back, and the connection closes so that later
   * continuations of that callback cannot use the transaction. Rejection does not cancel its work.
   */
  private synchronous<T>(result: T): T {
    if (typeof (result as { then?: unknown } | null)?.then === "function") {
      this.abandoned = true
      throw new Error("Board transaction callbacks must be synchronous")
    }
    return result
  }

  private transaction<T>(behavior: "deferred" | "immediate", run: (tx: BoardTransaction) => T): T {
    try {
      // The box is never a promise, so Drizzle's sync-driver callback check resolves for any `T`.
      return this.orm.transaction((tx) => ({ value: run(tx) }), { behavior }).value
    } finally {
      if (this.abandoned) this.close()
    }
  }
}

/**
 * Opens the single writer. Refuses an unknown or newer store before any write; creates a fresh
 * store in one immediate transaction. The caller must hold the home's ownership lock.
 */
export function openWriter(path: string): BoardDatabase {
  const statements = migrationStatements()
  const fresh = probe(path)
  const { client, orm } = connect(path, false)
  try {
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
    if (mode?.journal_mode !== "wal") throw new Error(`journal_mode stayed ${String(mode?.journal_mode)}`)
    orm.run(sql`pragma synchronous = FULL`)
    const incarnation = orm.transaction((tx) => {
      const found = classify(tx)
      if (!found.fresh) return found.incarnation
      if (!fresh) throw new StoreError(StoreErrorCode.Unknown, "store changed during open")
      for (const statement of statements) tx.run(sql.raw(statement))
      const created = randomUUID()
      tx.insert(storeMeta).values({
        id: 1,
        schemaVersion: SCHEMA_VERSION,
        minReaderVersion: READER_VERSION,
        schemaDigest: SCHEMA_DIGEST,
        incarnation: created,
        createdAt: new Date().toISOString(),
        writeCount: 0,
      }).run()
      return created
    }, { behavior: "immediate" })
    return new BoardDatabase(client, orm, incarnation, true)
  } catch(error) {
    client.close()
    throw error
  }
}

/** Opens a query-only connection to an existing compatible WAL store. Never initializes. */
export function openReader(path: string): BoardDatabase {
  migrationStatements()
  if (probe(path)) throw new StoreError(StoreErrorCode.Unknown, "store does not exist or is not initialized")
  const { client, orm } = connect(path, true)
  try {
    const found = orm.transaction((tx) => classify(tx))
    if (found.fresh) throw new StoreError(StoreErrorCode.Unknown, "store is not initialized")
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode`)
    if (mode?.journal_mode !== "wal") throw new StoreError(StoreErrorCode.Unknown, "store is not in WAL mode")
    return new BoardDatabase(client, orm, found.incarnation, false)
  } catch(error) {
    client.close()
    throw error
  }
}

/** Validated legacy input; storage derives sizes/digests rather than accepting copied source hashes. */
export type ImportSeed = {
  sessions: (typeof sessions.$inferInsert)[]
  teammates: (typeof teammates.$inferInsert)[]
  threads: (typeof threads.$inferInsert)[]
  messages: Omit<typeof messages.$inferInsert, "storeSeq" | "bodyBytes" | "bodySha256">[]
  recipients: (typeof messageRecipients.$inferInsert)[]
  receipts: (typeof receipts.$inferInsert)[]
  sequences: (typeof mailboxSequences.$inferInsert)[]
  ledger: Omit<typeof importLedger.$inferInsert, "id">
}

export class ImportStoreError extends Error {
  readonly committed: boolean
  constructor(committed: boolean, cause: unknown) {
    super(committed ? "import committed; closing the imported store failed" : "import did not commit", { cause })
    this.name = "ImportStoreError"
    this.committed = committed
  }
}

/** Creates schema and imported facts atomically. The caller holds offline ownership of this destination. */
export function createImportedStore(path: string, seed: ImportSeed): void {
  const statements = migrationStatements()
  validateImport(seed)
  const sidecars = ["-wal", "-shm", "-journal"].map((suffix) => `${path}${suffix}`)
  // lstat sees dangling links too. Never adopt, recover or delete a pre-existing database/sidecar.
  for (const candidate of [path, ...sidecars]) if (lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`import destination already exists: ${candidate}`)
  }
  const reserved = openSync(path, "wx", 0o600)
  const owned = fstatSync(reserved)
  closeSync(reserved)
  let client: DatabaseSync | undefined
  let committed = false
  try {
    const connection = connect(path, false)
    client = connection.client
    const { orm } = connection
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
    if (mode?.journal_mode !== "wal") throw new Error("import store did not enter WAL mode")
    orm.run(sql`pragma synchronous = FULL`)
    orm.transaction((tx) => {
      if (!classify(tx).fresh) throw new Error("import destination changed after reservation")
      for (const statement of statements) tx.run(sql.raw(statement))
      for (const row of seed.sessions) tx.insert(sessions).values(row).run()
      for (const row of seed.teammates) tx.insert(teammates).values(row).run()
      for (const row of seed.threads) tx.insert(threads).values(row).run()
      for (const row of seed.messages) tx.insert(messages).values({ ...row,
        bodyBytes: Buffer.byteLength(row.body), bodySha256: createHash("sha256").update(row.body).digest("hex") }).run()
      for (const row of seed.recipients) tx.insert(messageRecipients).values(row).run()
      for (const row of seed.receipts) tx.insert(receipts).values(row).run()
      for (const row of seed.sequences) tx.insert(mailboxSequences).values(row).run()
      tx.insert(importLedger).values({ ...seed.ledger, id: 1 }).run()
      tx.insert(storeMeta).values({ id: 1, schemaVersion: SCHEMA_VERSION, minReaderVersion: READER_VERSION,
        schemaDigest: SCHEMA_DIGEST, incarnation: randomUUID(), createdAt: seed.ledger.importedAt, writeCount: 0 }).run()
    }, { behavior: "immediate" })
    committed = true
    client.close()
  } catch(cause) {
    let failure = cause
    try { if (client?.isOpen) client.close() } catch(closeError) {
      failure = new AggregateError([cause, closeError], "import and store close failed")
    }
    if (!committed && !client?.isOpen) {
      const current = lstatSync(path, { throwIfNoEntry: false })
      // Leftover journals require explicit investigation; never unlink their main file or unknown sidecars.
      if (current?.isFile() && current.ino === owned.ino && current.dev === owned.dev
        && sidecars.every((file) => lstatSync(file, { throwIfNoEntry: false }) === undefined)) unlinkSync(path)
    }
    throw new ImportStoreError(committed, failure)
  }
}

function validateImport(seed: ImportSeed): void {
  stamp(seed.ledger.importedAt)
  for (const value of [seed.ledger.sourceManifest, seed.ledger.identityMapping, seed.ledger.report]) {
    if (canonicalJson(JSON.parse(value) as unknown) !== value) throw new Error("import provenance must be canonical JSON")
  }
  if (createHash("sha256").update(seed.ledger.sourceManifest).digest("hex") !== seed.ledger.sourceDigest) throw new Error("import source digest differs from manifest")
  for (const row of [...seed.sessions, ...seed.teammates, ...seed.threads, ...seed.messages]) stamp(row.createdAt)
  for (const row of seed.messages) {
    if (row.sourceMeta === undefined || row.sourceMeta === null || !row.body.isWellFormed()) throw new Error("imported message needs original metadata and valid UTF-8 text")
    if (row.expiresAt !== undefined && row.expiresAt !== null) stamp(row.expiresAt)
  }
  for (const row of seed.receipts) {
    if (row.sourceRecord === undefined || row.sourceRecord === null) throw new Error("imported receipt needs original source record")
    if (row.mailboxSeq !== undefined && row.mailboxSeq !== null && !Number.isSafeInteger(row.mailboxSeq)) throw new Error("invalid imported mailbox sequence")
    for (const value of [row.enqueuedAt, row.notifiedAt, row.readAt, row.ackedAt, row.cancelledAt, row.supersededAt]) {
      if (value !== undefined && value !== null) stamp(value)
    }
  }
  for (const row of seed.sequences) if (!Number.isSafeInteger(row.nextSeq) || row.nextSeq < 1) throw new Error("next imported mailbox sequence overflows")
}

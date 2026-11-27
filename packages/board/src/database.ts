import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { count, getTableName, sql } from "drizzle-orm"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { drizzle } from "drizzle-orm/node-sqlite"
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite"
import { deliveries, idleStreaks, importLedger, layouts, mailboxSequences, messageRecipients, messages, operationResultBodies, operationResults, receipts, runtimeBindings, sessionRecords, sessions, storeMeta, teammates, threads, tmuxSessionBindings, waits } from "./schema.ts"
import { array, canonicalJson, choice, digest, messageId, nullable, parseObject, sequence, stamp, text, unique, uuid } from "./operations/boundary.ts"
import { NAME_RE } from "./model.ts"

// Store initialization and version authority: .orchestrator/plans/v0.2.1/SPEC.md#exact-m01-declarations.

export const SCHEMA_VERSION = 8
export const READER_VERSION = 8
/** SHA-256 of the newest packaged migration.sql. Schema version N has applied migrations 1..N in order. */
export const SCHEMA_DIGEST = "25ae286513000b98b98e95827f9115858a45af9fb158bf8d3cbb43454f581571"
/** Per schema version, the SHA-256 of the migration that produced it. Never edit a released migration. */
const MIGRATION_DIGESTS = [
  "2af4615e859cce8422fcd6bd228543f1f0e670042f500660705c2a7d086683c7",
  "dd11731393006b695381d1d522240b1cac5b3e3144dda9cc273c754d8b138f29",
  "12aed110abbb5773fad2d27969f900252892e3bd069284a0921f71653f49569d",
  "16f5eb605b5ef309188ee741dcea7c27684fdfb6b0d9fdcf8d8769be73934c86",
  "2c7c45c1d13112bc2944de65927eb8634fb606ab4ba74a7e7c72985aeeab1e61",
  "3fc20a83c6b5ddc6bb92b1dfe75e6e00ad2136c1972a69e6cbfdc87c10102176",
  "08718e012ae2868b87abec9442ba10b360791ce5130529ff41120f601bf4fac5",
  SCHEMA_DIGEST,
] as const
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
 * Validates the packaged migrations once per process, before the first open touches a store.
 * Index `v` holds the statements that take schema version `v` to `v + 1`. Importing this module touches no file.
 */
let packagedSql: string[][] | undefined
function migrationSteps(): string[][] {
  if (packagedSql !== undefined) return packagedSql
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) })
  const hashes = migrations.map((migration) => migration.hash)
  if (hashes.join() !== MIGRATION_DIGESTS.join()) {
    throw new Error(`packaged migration digests ${hashes.join()} do not match ${MIGRATION_DIGESTS.join()}`)
  }
  packagedSql = migrations.map((migration) => migration.sql.map((statement) => statement.trim()).filter((statement) => statement !== ""))
  return packagedSql
}

function migrationStatements(): string[] {
  return migrationSteps().flat()
}

/**
 * `fresh` when the file holds no schema object; otherwise the compatible store's incarnation.
 * Reads only, so a refused store keeps its contents and journal mode.
 */
function classify(db: Executor): { fresh: true } | { fresh: false; incarnation: string } {
  const found = classifyAny(db)
  if (!found.fresh && found.version !== SCHEMA_VERSION) {
    throw new StoreError(StoreErrorCode.Unknown, `schema ${String(found.version)} needs an upgrade; start the daemon to apply it`)
  }
  return found
}

/** Like `classify`, but also accepts an older packaged schema, which only the writer upgrades. */
function classifyAny(db: Executor): { fresh: true } | { fresh: false; incarnation: string; version: number } {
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
  if (meta["schema_digest"] !== MIGRATION_DIGESTS[version - 1] || meta["id"] !== 1
    || typeof incarnation !== "string" || !UUID_RE.test(incarnation)
    || typeof createdAt !== "string" || !isStamp(createdAt)
    || !(writeCount === 0 || positive(writeCount))) {
    throw new StoreError(StoreErrorCode.Unknown, `schema ${String(version)} metadata is not this TTT's schema`)
  }
  return { fresh: false, incarnation, version }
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
function probe(path: string, upgradable = false): boolean {
  if (!existsSync(path)) return true
  const location = pathToFileURL(path)
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-journal`)) location.searchParams.set("immutable", "1")
  const client = new DatabaseSync(location, { readOnly: true })
  try {
    const db = drizzle({ client })
    return (upgradable ? classifyAny(db) : classify(db)).fresh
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
 * Opens the single writer. Refuses an unknown or newer store before any write. Creates a fresh store,
 * or applies the missing packaged migrations to an older one, in one immediate transaction. An upgrade
 * keeps every row, the incarnation and `write_count`. The caller must hold the home's ownership lock.
 */
export function openWriter(path: string): BoardDatabase {
  const steps = migrationSteps()
  const fresh = probe(path, true)
  const { client, orm } = connect(path, false)
  try {
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
    if (mode?.journal_mode !== "wal") throw new Error(`journal_mode stayed ${String(mode?.journal_mode)}`)
    orm.run(sql`pragma synchronous = FULL`)
    // A table rebuild drops a referenced table; SQLite allows that only with foreign keys off. The pragma is a
    // no-op inside a transaction, so it must stay here, before `orm.transaction` opens: the migration's own
    // `PRAGMA foreign_keys=OFF` lines run inside it and do nothing. `foreign_key_check` below proves the result.
    orm.run(sql`pragma foreign_keys = OFF`)
    const incarnation = orm.transaction((tx) => {
      const found = classifyAny(tx)
      if (!found.fresh) {
        if (found.version === SCHEMA_VERSION) return found.incarnation
        for (const statement of steps.slice(found.version).flat()) tx.run(sql.raw(statement))
        tx.update(storeMeta).set({ schemaVersion: SCHEMA_VERSION, minReaderVersion: READER_VERSION, schemaDigest: SCHEMA_DIGEST }).run()
        if (tx.all(sql`pragma foreign_key_check`).length > 0) throw new StoreError(StoreErrorCode.Unknown, "upgrade broke a foreign key")
        return found.incarnation
      }
      if (!fresh) throw new StoreError(StoreErrorCode.Unknown, "store changed during open")
      const statements = steps.flat()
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
    orm.run(sql`pragma foreign_keys = ON`)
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

/** A force rebuild found newer writes or an unsupported store and changed nothing. */
export class ForceRefusedError extends Error {
  constructor(reason: string, cause?: unknown) {
    super(`force refused: ${reason}`, { cause })
    this.name = "ForceRefusedError"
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
      insertSeed(tx, seed)
      if (tx.all(sql`pragma foreign_key_check`).length > 0) throw new Error("import broke a foreign key")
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

function insertSeed(tx: BoardTransaction, seed: ImportSeed): void {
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
}

/** Force-guard facts of an existing store. `importedAt`/`sourceDigest` are null when no import created it. */
export interface StoreInspection {
  incarnation: string
  schemaVersion: number
  writeCount: number
  importedAt: string | null
  sourceDigest: string | null
}

/** Per schema version, `sqlite_master` of a store created by the packaged migrations, built once in memory. */
const expectedShapes = new Map<number, string>()
function schemaShape(db: Executor): string {
  return JSON.stringify(db.all(sql`select type, name, tbl_name, sql from sqlite_master
    where name not like 'sqlite_%' order by type, name`, "arrays"))
}

function packagedShape(version: number): string {
  const cached = expectedShapes.get(version)
  if (cached !== undefined) return cached
  const client = new DatabaseSync(":memory:")
  try {
    const db = drizzle({ client })
    for (const statement of migrationSteps().slice(0, version).flat()) db.run(sql.raw(statement))
    const shape = schemaShape(db)
    expectedShapes.set(version, shape)
    return shape
  } finally {
    client.close()
  }
}

/**
 * All checks share the caller's snapshot. A store without a valid ledger never counts as a clean import.
 * An older packaged schema passes, so its backups stay restorable; the writer upgrades it on open.
 */
function inspection(tx: Executor): StoreInspection {
  const found = classifyAny(tx)
  if (found.fresh) throw new StoreError(StoreErrorCode.Unknown, "store is not initialized")
  if (schemaShape(tx) !== packagedShape(found.version)) throw new StoreError(StoreErrorCode.Unknown, "store schema objects differ from the packaged migration")
  const integrity = tx.all<{ integrity_check: string }>(sql`pragma integrity_check`)
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok" || tx.all(sql`pragma foreign_key_check`).length > 0) {
    throw new StoreError(StoreErrorCode.Unknown, "store fails integrity or foreign key checks")
  }
  const meta = tx.select({ writeCount: storeMeta.writeCount }).from(storeMeta).get()
  if (meta === undefined) throw new StoreError(StoreErrorCode.Unknown, "store_meta disappeared")
  const ledgers = tx.select().from(importLedger).all()
  const [ledger] = ledgers
  if (ledger === undefined) return { incarnation: found.incarnation, schemaVersion: found.version, writeCount: meta.writeCount, importedAt: null, sourceDigest: null }
  try {
    if (ledgers.length !== 1 || ledger.id !== 1) throw new Error("import_ledger must hold one row")
    validateLedger(ledger)
  } catch(error) {
    throw new StoreError(StoreErrorCode.Unknown, "import ledger is malformed", { cause: error })
  }
  return { incarnation: found.incarnation, schemaVersion: found.version, writeCount: meta.writeCount, importedAt: ledger.importedAt, sourceDigest: ledger.sourceDigest }
}

/** Offline-import destinations must be regular files; a symlink could redirect the rebuild outside the home. */
function regularFiles(path: string): { main: boolean; sidecars: boolean } {
  const main = lstatSync(path, { throwIfNoEntry: false })
  if (main !== undefined && !main.isFile()) throw new StoreError(StoreErrorCode.Unknown, `store path is not a regular file: ${path}`)
  let sidecars = false
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const found = lstatSync(`${path}${suffix}`, { throwIfNoEntry: false })
    if (found === undefined) continue
    if (!found.isFile()) throw new StoreError(StoreErrorCode.Unknown, `store sidecar is not a regular file: ${path}${suffix}`)
    sidecars = true
  }
  return { main: main !== undefined, sidecars }
}

/**
 * Reads the force-guard facts in one read snapshot, without writing or creating sidecars. Throws
 * `StoreError` for a missing, uninitialized, unknown, newer, corrupt or non-regular store, or one with
 * crash sidecars (only `rebuildImportedStore` recovers those). The caller holds offline ownership.
 */
export function inspectStore(path: string): StoreInspection {
  migrationStatements()
  const files = regularFiles(path)
  if (!files.main) throw new StoreError(StoreErrorCode.Unknown, "store does not exist")
  if (files.sidecars) throw new StoreError(StoreErrorCode.Unknown, "store has journal sidecars; only a force rebuild recovers them")
  const location = pathToFileURL(path)
  location.searchParams.set("immutable", "1")
  const client = new DatabaseSync(location, { readOnly: true })
  try {
    return drizzle({ client }).transaction((tx) => inspection(tx))
  } catch(error) {
    if (error instanceof StoreError) throw error
    throw new StoreError(StoreErrorCode.Unknown, "store is not readable", { cause: error })
  } finally {
    client.close()
  }
}

function closedWithoutSidecars(path: string): void {
  if (regularFiles(path).sidecars) throw new StoreError(StoreErrorCode.Unknown, `store kept journal sidecars after close: ${path}`)
}

function flushFile(path: string): void {
  const fd = openSync(path, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/**
 * Snapshot of a stopped store under caller-held ownership. The source must pass schema and integrity
 * checks; `VACUUM INTO` writes a consistent copy that includes committed WAL pages. The copy is flushed,
 * then checked again from its own bytes. Returns the copy's facts. `target` must not exist.
 */
export function snapshotStore(source: string, target: string): StoreInspection {
  migrationStatements()
  if (!regularFiles(source).main) throw new StoreError(StoreErrorCode.Unknown, "store does not exist")
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new Error(`snapshot target already exists: ${target}`)
  const { client, orm } = connect(source, false)
  let found: StoreInspection
  try {
    found = orm.transaction((tx) => inspection(tx))
    orm.run(sql`vacuum into ${target}`)
  } finally {
    client.close()
  }
  closedWithoutSidecars(source)
  flushFile(target)
  const copy = inspectStore(target)
  if (copy.incarnation !== found.incarnation || copy.writeCount !== found.writeCount) throw new StoreError(StoreErrorCode.Unknown, "snapshot differs from its source")
  return copy
}

/**
 * Lets SQLite recover the stopped store's journal, checkpoints any WAL and closes, so the main file holds
 * every commit and no sidecar remains to replay into a different main file. Any SQLite file qualifies;
 * restore may replace a store that fails TTT checks. The caller holds offline ownership.
 */
export function settleStore(path: string): void {
  if (!regularFiles(path).main) throw new StoreError(StoreErrorCode.Unknown, "store does not exist")
  const { client, orm } = connect(path, false)
  try {
    orm.get(sql`select count(*) from sqlite_master`)
    const checkpoint = orm.get<{ busy: number }>(sql`pragma wal_checkpoint(TRUNCATE)`)
    if (checkpoint?.busy !== 0) throw new StoreError(StoreErrorCode.Unknown, "WAL checkpoint did not complete")
  } finally {
    client.close()
  }
  closedWithoutSidecars(path)
}

/**
 * Gives a checked, closed store copy a new incarnation in one immediate transaction, then flushes and closes
 * it without sidecars. Restore runs this on its staged copy before installation, so intake never sees the
 * snapshot's old incarnation. The caller holds offline ownership of this file.
 */
export function replaceIncarnation(path: string, incarnation: string): void {
  migrationStatements()
  if (!UUID_RE.test(incarnation)) throw new Error("incarnation must be a canonical UUID")
  const files = regularFiles(path)
  if (!files.main || files.sidecars) throw new StoreError(StoreErrorCode.Unknown, "store copy is missing or has journal sidecars")
  const { client, orm } = connect(path, false)
  try {
    // `VACUUM INTO` copies are delete-journal; every installed store is WAL so readers may open it first.
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
    if (mode?.journal_mode !== "wal") throw new Error(`journal_mode stayed ${String(mode?.journal_mode)}`)
    orm.run(sql`pragma synchronous = FULL`)
    orm.transaction((tx) => {
      inspection(tx)
      tx.update(storeMeta).set({ incarnation }).run()
    }, { behavior: "immediate" })
  } finally {
    client.close()
  }
  closedWithoutSidecars(path)
  flushFile(path)
}

/**
 * Force rebuild in place, also repeating an interrupted import. Without sidecars a read-only snapshot
 * refuses unknown, newer or written stores before any write. Sidecars from a killed import or rebuild go
 * through SQLite's normal recovery on the writable open. One immediate transaction then either imports
 * into a store with no schema objects (an interrupted fresh import) or rechecks schema, integrity, ledger
 * and `write_count = 0` and replaces every domain row with a new incarnation. A refusal throws
 * `ForceRefusedError` and commits nothing. The caller holds offline ownership of this destination.
 */
export function rebuildImportedStore(path: string, seed: ImportSeed): void {
  const statements = migrationStatements()
  validateImport(seed)
  let files: { main: boolean; sidecars: boolean }
  try {
    files = regularFiles(path)
    if (!files.main) throw new StoreError(StoreErrorCode.Unknown, "store does not exist")
    if (!files.sidecars && !probe(path, true)) guard(inspectStore(path))
  } catch(error) {
    throw error instanceof ForceRefusedError ? error : new ForceRefusedError("existing store schema is unknown or newer", error)
  }
  let committed = false
  // Set inside the transaction callback; the assertion stops narrowing to `false` at the catch.
  let guarded = false as boolean
  let client: DatabaseSync | undefined
  try {
    const connection = connect(path, false)
    client = connection.client
    const { orm } = connection
    // A store without schema objects (zero bytes, or a rolled-back initialization in DELETE mode) holds no
    // data yet; give it WAL/FULL before the schema transaction, like `createImportedStore`. The read lets
    // SQLite recover any journal first. Unknown stores refuse here, before any TTT write.
    if (classifyAny(orm).fresh) {
      const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
      if (mode?.journal_mode !== "wal") throw new Error("import store did not enter WAL mode")
    }
    orm.run(sql`pragma synchronous = FULL`)
    // Foreign keys off for an older store's table rebuild, as in `openWriter`: outside the transaction, or the
    // pragma is ignored. Checked before commit.
    orm.run(sql`pragma foreign_keys = OFF`)
    orm.transaction((tx) => {
      let fresh: boolean
      try {
        fresh = classifyAny(tx).fresh
        if (!fresh) {
          const found = inspection(tx)
          guard(found)
          // The seed has the current shape: bring an older imported store up first, inside this transaction.
          for (const statement of migrationSteps().slice(found.schemaVersion).flat()) tx.run(sql.raw(statement))
          // Runtime facts the sources cannot recreate. Under `write_count = 0` these stay empty; check anyway.
          for (const table of [runtimeBindings, tmuxSessionBindings, waits, idleStreaks, deliveries, layouts, sessionRecords]) {
            const rows = tx.select({ n: count() }).from(table).get()?.n ?? 0
            if (rows > 0) throw new ForceRefusedError(`${String(rows)} ${getTableName(table)} row${rows === 1 ? "" : "s"} after the import`)
          }
        }
      } catch(error) {
        throw error instanceof ForceRefusedError ? error : new ForceRefusedError("existing store schema is unknown or newer", error)
      }
      guarded = true
      if (fresh) {
        for (const statement of statements) tx.run(sql.raw(statement))
      } else {
        for (const table of [deliveries, operationResultBodies, operationResults, receipts, messageRecipients, mailboxSequences, messages, threads, teammates, sessions, importLedger, storeMeta]) {
          tx.delete(table).run()
        }
        // A rebuild assigns the same `store_seq` values as a fresh import of the same sources.
        tx.run(sql`delete from sqlite_sequence where name = 'messages'`)
      }
      insertSeed(tx, seed)
      if (tx.all(sql`pragma foreign_key_check`).length > 0) throw new Error("import broke a foreign key")
    }, { behavior: "immediate" })
    committed = true
    const mode = orm.get<{ journal_mode: string }>(sql`pragma journal_mode = WAL`)
    if (mode?.journal_mode !== "wal") throw new Error(`journal_mode stayed ${String(mode?.journal_mode)}`)
    client.close()
  } catch(cause) {
    let failure = cause
    try { if (client?.isOpen) client.close() } catch(closeError) {
      failure = new AggregateError([cause, closeError], "rebuild and store close failed")
    }
    // Before the guard passed nothing was written: an open or recovery failure is a refusal too.
    if (!guarded) throw cause instanceof ForceRefusedError ? cause : new ForceRefusedError("existing store could not be opened", failure)
    throw new ImportStoreError(committed, failure)
  }
}

function guard(found: StoreInspection): void {
  if (found.importedAt === null) throw new ForceRefusedError("the store was not created by an import")
  if (found.writeCount > 0) throw new ForceRefusedError(`${String(found.writeCount)} write${found.writeCount === 1 ? "" : "s"} after the import`)
}

const SOURCE_OUTCOMES = ["imported", "derived", "transient", "excluded", "blocking"] as const

/** Canonical JSON alone admits `null` or `[]`; force must see the exact provenance an import writes. */
function validateLedger(ledger: Omit<typeof importLedger.$inferSelect, "id">): void {
  stamp(ledger.importedAt)
  const canonical = (value: string): unknown => {
    const parsed = JSON.parse(value) as unknown
    if (canonicalJson(parsed) !== value) throw new Error("import provenance must be canonical JSON")
    return parsed
  }
  if (createHash("sha256").update(ledger.sourceManifest).digest("hex") !== ledger.sourceDigest) throw new Error("import source digest differs from manifest")
  const name = (value: unknown): string => {
    const result = text(value)
    if (!NAME_RE.test(result)) throw new Error("invalid provenance name")
    return result
  }
  const files = (value: unknown): unknown[] => array(value, (item) => {
    const entry = parseObject(item, ["path", "sha256", "kind", "outcome", "reason"])
    text(entry["path"])
    nullable(entry["sha256"], digest)
    text(entry["kind"])
    choice(entry["outcome"], SOURCE_OUTCOMES)
    text(entry["reason"])
    return entry
  })
  const manifest = parseObject(canonical(ledger.sourceManifest), ["files", "sessions"])
  files(manifest["files"])
  unique(array(manifest["sessions"], (item) => {
    const session = parseObject(item, ["name", "mailboxes"])
    unique(array(session["mailboxes"], text), (mailbox) => mailbox)
    return text(session["name"])
  }), (session) => session)
  // Source labels are historical text; generated targets must be valid current names.
  const assignment = (o: Record<string, unknown>): string => {
    text(o["source"])
    name(o["target"])
    text(o["reason"])
    return uuid(o["id"])
  }
  const mapping = parseObject(canonical(ledger.identityMapping), ["sessions", "teammates"])
  const sessionIds = new Set(unique(array(mapping["sessions"], (item) => assignment(parseObject(item, ["source", "target", "reason", "id"]))), (id) => id))
  unique(array(mapping["teammates"], (item) => {
    const o = parseObject(item, ["source", "target", "reason", "session", "sessionId", "id"])
    text(o["session"])
    if (!sessionIds.has(uuid(o["sessionId"]))) throw new Error("teammate mapping names an unknown session")
    return assignment(o)
  }), (id) => id)
  const report = parseObject(canonical(ledger.report), ["importedAt", "sourceDigest", "mapping", "counts", "files", "missingReceipts"])
  if (report["importedAt"] !== ledger.importedAt || report["sourceDigest"] !== ledger.sourceDigest
    || canonicalJson(report["mapping"]) !== ledger.identityMapping || canonicalJson(report["files"]) !== canonicalJson(manifest["files"])) {
    throw new Error("import report differs from its ledger")
  }
  const counts = parseObject(report["counts"], ["sessions", "teammates", "threads", "messages", "recipients", "receipts"])
  for (const count of Object.values(counts)) sequence(count)
  array(report["missingReceipts"], (item) => {
    const o = parseObject(item, ["session", "messageId", "recipient"])
    return [text(o["session"]), messageId(o["messageId"]), text(o["recipient"])]
  })
}


function validateImport(seed: ImportSeed): void {
  validateLedger(seed.ledger)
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

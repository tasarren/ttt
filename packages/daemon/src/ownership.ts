import { closeSync, lstatSync, openSync } from "node:fs"
import { lstat, mkdir, realpath, unlink } from "node:fs/promises"
import { createConnection } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import { CliError, isErrno } from "@ttt/core"

export function isBusy(error: unknown): boolean {
  return error instanceof Error && (("errcode" in error && error.errcode === 5)
    || (error.cause !== undefined && isBusy(error.cause)))
}

export function socketPath(home: string): string {
  return join(home, "run", "ttt.sock")
}

/** Owns canonical home resolution, exclusive SQLite POSIX ownership lock, probing, and stale-socket recovery. */
export class HomeOwnership {
  readonly home: string

  constructor(home: string) {
    this.home = home
  }

  get socketPath(): string {
    return socketPath(this.home)
  }

  static async canonical(input: string, create: boolean): Promise<string | undefined> {
    if (create) await mkdir(input, { recursive: true, mode: 0o700 })
    let home: string
    try {
      home = await realpath(input)
    } catch(error) {
      if (!create && isErrno(error, "ENOENT")) return undefined
      throw error
    }
    if (!(await lstat(home)).isDirectory()) throw new CliError(`not a TTT home directory: ${home}`, 2)
    const bytes = Buffer.byteLength(socketPath(home))
    if (bytes > 107) throw new CliError(`socket pathname is ${bytes} UTF-8 bytes; Linux limit is 107: ${socketPath(home)}`, 2)
    if (create) {
      await mkdir(join(home, "run"), { recursive: true, mode: 0o700 })
      const run = await lstat(join(home, "run"))
      if (!run.isDirectory() || run.isSymbolicLink()) throw new CliError("run must be a real directory", 2)
    }
    return home
  }

  /** Retain this closure strongly until all application workers and sockets have closed. */
  acquire(): () => void {
    const path = join(this.home, "run", "owner.db")
    // File creation/close must finish before SQLite obtains POSIX locks on this inode.
    try { closeSync(openSync(path, "wx", 0o600)) } catch(error) { if (!isErrno(error, "EEXIST")) throw error }
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new CliError("owner.db must be a regular file", 4)
    const client = new DatabaseSync(path)
    const db = drizzle({ client })
    try {
      db.run(sql`pragma busy_timeout = 0`)
      db.run(sql`pragma locking_mode = EXCLUSIVE`)
      db.run(sql`pragma journal_mode = DELETE`)
      db.run(sql`pragma synchronous = FULL`)
      db.transaction((tx) => {
        tx.run(sql`create table if not exists owner (id integer primary key check(id = 1), value integer not null)`)
        tx.run(sql`insert into owner values (1, 0) on conflict(id) do update set value = 1 - value`)
      }, { behavior: "exclusive" })
    } catch(error) {
      client.close()
      throw error
    }
    return () => { if (client.isOpen) client.close() }
  }

  /** Client processes only. Opening/closing this file in its owner can release that owner's POSIX lock. */
  probe(): "available" | "held" | "missing" | "uncertain" {
    const path = join(this.home, "run", "owner.db")
    let client: DatabaseSync | undefined
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink()) return "uncertain"
      client = new DatabaseSync(path, { readOnly: true })
      const db = drizzle({ client })
      db.run(sql`pragma busy_timeout = 0`)
      const rows = db.all<{ id: unknown; value: unknown }>(sql`select id, value from owner`)
      return rows.length === 1 && rows[0]?.id === 1 && Number.isSafeInteger(rows[0].value) ? "available" : "uncertain"
    } catch(error) {
      if (isBusy(error)) return "held"
      return isErrno(error, "ENOENT") ? "missing" : "uncertain"
    } finally {
      client?.close()
    }
  }

  /** Only the held owner may reclaim a demonstrably stale socket. */
  async recoverSocket(): Promise<void> {
    const path = this.socketPath
    try {
      if (!(await lstat(path)).isSocket()) throw new CliError(`socket path contains a non-socket: ${path}`, 4)
    } catch(error) {
      if (isErrno(error, "ENOENT")) return
      throw error
    }
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(path)
      const timer = setTimeout(() => { socket.destroy(); reject(new CliError("socket status is uncertain", 4)) }, 500)
      socket.once("connect", () => {
        clearTimeout(timer)
        socket.destroy()
        reject(new CliError("another live endpoint occupies socket path", 4))
      })
      socket.once("error", (error) => {
        clearTimeout(timer)
        socket.destroy()
        if (isErrno(error, "ECONNREFUSED")) resolve()
        else reject(error)
      })
    })
    await unlink(path)
  }
}

export async function canonicalHome(input: string, create: boolean): Promise<string | undefined> {
  return HomeOwnership.canonical(input, create)
}

export function acquireOwnership(home: string): () => void {
  return new HomeOwnership(home).acquire()
}

export function probeOwnership(home: string): "available" | "held" | "missing" | "uncertain" {
  return new HomeOwnership(home).probe()
}

export async function recoverSocket(home: string): Promise<void> {
  return new HomeOwnership(home).recoverSocket()
}

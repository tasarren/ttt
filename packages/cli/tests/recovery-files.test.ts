/**
 * Recovery-file fault oracles over the real `RecoveryStore`. Each publication, flush and cleanup syscall is
 * intercepted in this test only (FileHandle prototype and the builtin `fs.promises` exports); there is no
 * production seam. Every case asserts that the intended syscall was reached and what was dispatched.
 * The connection is synthetic: this proves local persistence, syscall and dispatch order only, not daemon
 * commit or replay. The real-daemon tests in recovery.test.ts own those.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promises as fsp, rmSync } from "node:fs"
import type { PathLike } from "node:fs"
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile as createEntry } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { test } from "node:test"
import type { TestContext } from "node:test"

import { canonicalJson } from "@ttt/board"
import type { RequestV1 } from "@ttt/board"

import { CliError } from "../src/cli-error.ts"
import type { ApiCall, ApiOutcome, DaemonConnection } from "../src/client/connection.ts"
import { executeDurably, retrySaved } from "../src/client/invoke.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { RecoveryStore } from "../src/client/recovery.ts"

const LIMIT = { timeout: 60_000 }
const SESSION = "00000000-0000-4000-8000-000000000001"
const ALICE = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000002" }
const BOB = { sessionId: SESSION, teammateId: "00000000-0000-4000-8000-000000000003" }

type Hit = "write" | "file-sync" | "link" | "stage-unlink" | "unlink" | "dir-sync" | "ancestor-sync"
type Fault = { hit: Hit; code: string; times: number }
type Handle = { sync: (this: FileHandle) => Promise<void>; writeFile: (this: FileHandle, data: string) => Promise<void> }

function request(incarnation: string): RequestV1 {
  return { v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), incarnation, configRevision: "a".repeat(64),
    caller: { mode: "explicit" }, op: "send", input: { actor: ALICE, targets: [BOB], body: "file fault body", subject: null,
      priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } }
}

/**
 * One private home below a test-owned parent. `ancestor-sync` names the parent's directory flush, which only
 * `flushChain` performs; other directory flushes are `dir-sync`. `arm` sets the next fault, `events` records
 * every intercepted syscall and each dispatch in order.
 */
async function harness(t: TestContext, missing = false) {
  const parent = await mkdtemp(join(tmpdir(), "ttt-recovery-files-"))
  // `missing` leaves parent/a/b/home absent so publication itself creates the chain below the ancestor.
  const home = missing ? join(parent, "a", "b", "home") : join(parent, "home")
  if (!missing) await mkdir(home, { mode: 0o700 })
  const ancestor = (await stat(parent)).ino
  const events: string[] = []
  let fault: Fault | null = null
  // `hit` is an attempt, `hit:failed` an injected failure and `hit:ok` a real syscall that completed.
  const fail = (hit: Hit): void => {
    events.push(hit)
    if (fault?.hit !== hit || fault.times === 0) return
    fault.times -= 1
    events.push(`${hit}:failed`)
    throw Object.assign(new Error(`injected ${hit}`), { code: fault.code })
  }

  const probe = await open(parent, "r")
  const proto = Object.getPrototypeOf(probe) as Handle
  await probe.close()
  const { sync, writeFile } = proto
  const { link, open: openFile, unlink } = fsp
  let beforeOpen: ((path: string) => void) | null = null
  const openMock = t.mock.method(fsp, "open", async(path: PathLike, flags?: number | string, mode?: number) => {
    beforeOpen?.(String(path))
    return openFile(path, flags, mode)
  })
  t.mock.method(proto, "writeFile", async function(this: FileHandle, data: string) {
    fail("write")
    return writeFile.call(this, data)
  })
  t.mock.method(proto, "sync", async function(this: FileHandle) {
    const found = await this.stat()
    const hit: Hit = found.isDirectory() ? (found.ino === ancestor ? "ancestor-sync" : "dir-sync") : "file-sync"
    fail(hit)
    await sync.call(this)
    events.push(`${hit}:ok`)
  })
  const linkMock = t.mock.method(fsp, "link", async(from: PathLike, to: PathLike) => { fail("link"); return link(from, to) })
  const unlinkMock = t.mock.method(fsp, "unlink", async(path: PathLike) => {
    fail(String(path).includes(".tmp.") ? "stage-unlink" : "unlink")
    return unlink(path)
  })
  syncBuiltinESMExports()
  t.after(async() => {
    openMock.mock.restore()
    linkMock.mock.restore()
    unlinkMock.mock.restore()
    syncBuiltinESMExports()
    await rm(parent, { recursive: true, force: true })
  })

  const calls: ApiCall[] = []
  let afterDispatch: Fault | null = null
  const connection = {
    call: async(frame: ApiCall): Promise<ApiOutcome> => {
      events.push("dispatch")
      calls.push(frame)
      if (afterDispatch !== null) { fault = afterDispatch; afterDispatch = null }
      const sent = (frame as Extract<ApiCall, { type: "execute" }>).request
      return { kind: "result", outcome: "committed", requestId: sent.requestId, incarnation: sent.incarnation, nextRequestId: null,
        result: { resultVersion: 1, op: "send", kind: "snapshot", data: {} } }
    },
  } as unknown as DaemonConnection
  const output = new RecoveryOutput(new Writable({ write(_chunk, _encoding, done) { done() } }))
  const store = await RecoveryStore.open(home)
  const options = { store, connection, output }
  return {
    home, events, calls, options,
    arm(next: Fault | null): void { fault = next },
    armAfterDispatch(next: Fault): void { afterDispatch = next },
    onOpen(hook: ((path: string) => void) | null): void { beforeOpen = hook },
    folder(incarnation: string): string { return join(home, "recovery", incarnation) },
    async files(incarnation: string): Promise<string[]> {
      try { return (await readdir(join(home, "recovery", incarnation))).sort() } catch(error) {
        if ((error as { code?: unknown }).code === "ENOENT") return []
        throw error
      }
    },
  }
}

function injected(hit: Hit, code: string): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message === `injected ${hit}` && (error as { code?: unknown }).code === code
}

/** The last ancestor flush that really completed follows every injected failure and precedes the last dispatch. */
function flushedBeforeDispatch(events: string[]): boolean {
  const dispatch = events.lastIndexOf("dispatch")
  const ok = events.lastIndexOf("ancestor-sync:ok", dispatch)
  const failed = events.findLastIndex((event) => event.endsWith(":failed"))
  return dispatch > 0 && ok >= 0 && ok > failed
}

/** The exact canonical request reached the wire, not only its key. */
function sentExactly(calls: ApiCall[], expected: RequestV1[]): void {
  assert.deepEqual(calls.map((call) => (call as Extract<ApiCall, { type: "execute" }>).request), expected)
}

test("each failed publication step dispatches nothing and leaves its exact file evidence", LIMIT, async(t) => {
  // Expected directory contents after the failure: staging only, published plus staging, or published only.
  const cases: [Hit, "staging" | "both" | "published"][] = [
    ["write", "staging"], ["file-sync", "staging"], ["link", "staging"], ["stage-unlink", "both"], ["ancestor-sync", "published"],
  ]
  for (const [hit, left] of cases) {
    await t.test(hit, async(t) => {
      const h = await harness(t)
      const sent = request(randomUUID())
      h.arm({ hit, code: "EIO", times: 1 })
      await assert.rejects(executeDurably({ ...h.options, request: sent }), injected(hit, "EIO"))
      assert.ok(h.events.includes(hit), `${hit} was reached`)
      assert.equal(h.calls.length, 0)
      const names = await h.files(sent.incarnation)
      const final = `${sent.requestId}.json`
      const stages = names.filter((name) => name.startsWith(`.${sent.requestId}.tmp.`))
      assert.equal(names.length, left === "both" ? 2 : 1, names.join(","))
      assert.equal(names.includes(final), left !== "staging")
      assert.equal(stages.length, left === "published" ? 0 : 1)
      // Exact bytes left behind: nothing before the write, the canonical request after it.
      const canonical = canonicalJson(sent)
      for (const name of names) {
        const path = join(h.folder(sent.incarnation), name)
        assert.equal(await readFile(path, "utf8"), hit === "write" ? "" : canonical, name)
        assert.equal((await stat(path)).mode & 0o777, 0o600, name)
      }
      if (left === "both") {
        const [a, b] = await Promise.all(names.map((name) => stat(join(h.folder(sent.incarnation), name))))
        assert.ok(a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev, "staging and published share one inode")
      }
      if (left === "staging") {
        assert.equal(await h.options.store.select(sent.requestId, sent.incarnation), null)
        return
      }
      // The published record retries once; confirm flushes the same ancestor again before the wire call.
      const saved = await h.options.store.load(sent.requestId, sent.incarnation)
      await retrySaved({ ...h.options, saved })
      sentExactly(h.calls, [sent])
      assert.ok(flushedBeforeDispatch(h.events), "a completed ancestor flush follows the failure and precedes dispatch")
      assert.deepEqual(await h.files(sent.incarnation), stages)
    })
  }
})

test("a repeated ancestor EACCES refuses publication and retry until the same ancestor flushes", LIMIT, async(t) => {
  const h = await harness(t)
  const sent = request(randomUUID())
  h.arm({ hit: "ancestor-sync", code: "EACCES", times: 2 })
  await assert.rejects(executeDurably({ ...h.options, request: sent }), injected("ancestor-sync", "EACCES"))
  const saved = await h.options.store.load(sent.requestId, sent.incarnation)
  await assert.rejects(retrySaved({ ...h.options, saved }), injected("ancestor-sync", "EACCES"))
  assert.equal(h.calls.length, 0)
  assert.equal(h.events.filter((event) => event === "ancestor-sync").length, 2)
  assert.deepEqual(await h.files(sent.incarnation), [`${sent.requestId}.json`])

  await retrySaved({ ...h.options, saved })
  sentExactly(h.calls, [sent])
  assert.equal(h.events.filter((event) => event === "ancestor-sync").length, 3)
  assert.equal(h.events.filter((event) => event === "ancestor-sync:failed").length, 2)
  assert.ok(flushedBeforeDispatch(h.events))
  assert.deepEqual(await h.files(sent.incarnation), [])
})

test("an interrupted first mkdir below an existing parent is flushed by that parent before dispatch", LIMIT, async(t) => {
  const h = await harness(t, true)
  const sent = request(randomUUID())
  h.arm({ hit: "ancestor-sync", code: "EIO", times: 1 })
  await assert.rejects(executeDurably({ ...h.options, request: sent }), injected("ancestor-sync", "EIO"))
  // The first mkdir (parent/a) happened; its parent flush failed, so nothing below it exists or was sent.
  assert.deepEqual(h.events, ["ancestor-sync", "ancestor-sync:failed"])
  assert.equal(h.calls.length, 0)
  assert.deepEqual(await readdir(join(h.home, "..", "..", "..")), ["a"])
  assert.deepEqual(await readdir(join(h.home, "..", "..")), [])

  // Publication again: `a` now exists, so only the final chain flush can prove its entry. It must precede execute.
  await executeDurably({ ...h.options, request: sent })
  sentExactly(h.calls, [sent])
  assert.ok(flushedBeforeDispatch(h.events), "the same parent completed a flush before dispatch")
})

test("a FIFO swapped in between confirm's load and its flush reopen refuses without blocking or dispatch", LIMIT, async(t) => {
  const h = await harness(t)
  const sent = request(randomUUID())
  h.arm({ hit: "ancestor-sync", code: "EIO", times: 1 })
  await assert.rejects(executeDurably({ ...h.options, request: sent }), injected("ancestor-sync", "EIO"))
  const saved = await h.options.store.load(sent.requestId, sent.incarnation)
  const path = join(h.home, "recovery", sent.incarnation, `${sent.requestId}.json`)
  // confirm() opens the record twice: once in load(), once to flush it. Replace it just before the second.
  let opens = 0
  h.onOpen((opened) => {
    if (opened !== path || ++opens !== 2) return
    rmSync(path)
    execFileSync("mkfifo", ["-m", "600", path])
  })
  await assert.rejects(retrySaved({ ...h.options, saved }), /invalid recovery record: record replaced before flush/)
  h.onOpen(null)
  assert.equal(opens, 2)
  assert.equal(h.calls.length, 0)
  assert.ok((await stat(path)).isFIFO())
})

test("list pages past top-level and child entries whose names contain a backslash", LIMIT, async(t) => {
  const h = await harness(t)
  const sent = request(randomUUID())
  await h.options.store.publish(sent)
  const root = join(h.options.store.home, "recovery")
  // Linux permits a backslash in an entry name. It is literal, never a separator or escape.
  await createEntry(join(root, "a\\bad"), "", { mode: 0o600 })
  await createEntry(join(root, sent.incarnation, "x\\y.json"), "", { mode: 0o600 })
  await mkdir(join(root, "z-entry"), { mode: 0o700 })
  const seen: { path: string; condition: string }[] = []
  let after: string | undefined
  for (let page = 0; page < 10; page++) {
    const listed = await h.options.store.list({ max: 1, ...(after === undefined ? {} : { after }) })
    seen.push(...listed.items.map((item) => ({ path: item.path, condition: item.condition })))
    if (listed.next === null) break
    after = listed.next
  }
  const sorted = (items: typeof seen) => items.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  assert.deepEqual(sorted(seen), sorted([
    { path: "a\\bad", condition: "invalid" },
    { path: `${sent.incarnation}/x\\y.json`, condition: "invalid" },
    { path: `${sent.incarnation}/${sent.requestId}.json`, condition: "pending" },
    { path: "z-entry", condition: "invalid" },
  ]))
  assert.equal(h.calls.length, 0)
})

test("cleanup unlink or directory-flush failure reports a committed operation and keeps retry safe", LIMIT, async(t) => {
  const committed = (error: unknown): boolean => error instanceof CliError && error.exitCode === 3
    && /^operation committed; local recovery cleanup unresolved for request [0-9a-f-]{36} in incarnation [0-9a-f-]{36} \(inspect with: ttt recover show /.test(error.message)

  await t.test("unlink", async(t) => {
    const h = await harness(t)
    const sent = request(randomUUID())
    h.armAfterDispatch({ hit: "unlink", code: "EIO", times: 1 })
    await assert.rejects(executeDurably({ ...h.options, request: sent }), committed)
    assert.equal(h.calls.length, 1)
    assert.ok(h.events.indexOf("unlink") > h.events.indexOf("dispatch"))
    assert.deepEqual(await h.files(sent.incarnation), [`${sent.requestId}.json`])
    // The retained record retries the same key; the peer would replay, and cleanup then completes.
    await retrySaved({ ...h.options, saved: await h.options.store.load(sent.requestId, sent.incarnation) })
    sentExactly(h.calls, [sent, sent])
    assert.deepEqual(await h.files(sent.incarnation), [])
  })

  await t.test("directory flush", async(t) => {
    const h = await harness(t)
    const sent = request(randomUUID())
    h.armAfterDispatch({ hit: "dir-sync", code: "EIO", times: 1 })
    await assert.rejects(executeDurably({ ...h.options, request: sent }), committed)
    sentExactly(h.calls, [sent])
    const dispatch = h.events.indexOf("dispatch")
    assert.ok(h.events.indexOf("unlink", dispatch) > dispatch && h.events.indexOf("dir-sync", dispatch) > dispatch)
    // The unlink happened; only its directory flush is unproven, which the error reports.
    assert.deepEqual(await h.files(sent.incarnation), [])
  })
})

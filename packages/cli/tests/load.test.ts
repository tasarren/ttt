import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { cpus, totalmem } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, vi } from "vitest"
import { MailboxOperations, openWriter } from "@ttt/board"

import { DaemonConnection } from "../src/client/connection.ts"
import type { ApiCall, ApiOutcome } from "../src/client/connection.ts"
import { dispose, pids, status, tempHome, ttt } from "./fixtures/daemon.ts"

// ACC-35 (TASK-34): finite workload on the product schema. Run by `pnpm run check:load`, not `pnpm run check`.
const S = "00000000-0000-4000-8000-0000000000a0"
const [A, B, C, D] = [1, 2, 3, 4].map((n) => ({ sessionId: S, teammateId: `00000000-0000-4000-8000-00000000000${String(n)}` }))
const BINDINGS = [2, 3, 4].map((n) => `00000000-0000-4000-8000-0000000000b${String(n)}`)
const OUT = new URL(`../../../.orchestrator/tmp/storage-load-${String(Date.now())}/`, import.meta.url).pathname
const sha = (text: string): string => createHash("sha256").update(text).digest("hex")
const size = async(path: string): Promise<number> => (await stat(path).catch(() => ({ size: 0 }))).size

/** Grows seeded history to `total` messages to B, C and D; the newest `unread` per recipient stay unread. Store stopped. */
function shape(path: string, total: number, unread: number): void {
  const db = new DatabaseSync(path)
  db.function("sha", (text) => sha(String(text)))
  db.exec(`pragma foreign_keys=on; begin;
    insert or ignore into sessions values ('${S}','Load','load','2026-10-01T00:00:00.000Z');
    insert or ignore into teammates (id,session_id,name,name_key,origin,created_at) values ${[A, B, C, D].map((t, i) => `('${t!.teammateId}','${S}','T${String(i)}','t${String(i)}','tmux','2026-10-01T00:00:00.000Z')`).join(",")};
    insert or ignore into runtime_bindings (id,teammate_id,kind,descriptor,active,created_at) values ${BINDINGS.map((b, i) => `('${b}','${[B, C, D][i]!.teammateId}','tmux','${b}',1,'2026-10-01T00:00:00.000Z')`).join(",")};
    create temp table n as with recursive k(i) as (select (select count(*) from messages where source_meta = 'seed') union all select i+1 from k where i+1<${String(total)}) select i from k where i<${String(total)};
    insert or ignore into threads (id,creator_session_id,subject,created_at) select printf('ttt-20261001-120000-%08x', i - i%100), '${S}', null, strftime('%Y-%m-%dT%H:%M:%fZ', 1790000000 + i/1000.0, 'unixepoch') from n where i%100 = 0;
    insert into messages (id,thread_id,sender_id,created_at,kind,priority,reply_expected,body,body_bytes,body_sha256,source_meta)
      select printf('ttt-20261001-120000-%08x', i), printf('ttt-20261001-120000-%08x', i - i%100), '${A!.teammateId}', strftime('%Y-%m-%dT%H:%M:%fZ', 1790000000 + i/1000.0, 'unixepoch'),
        'message', 'normal', 0, printf('%0200d', i), 200, sha(printf('%0200d', i)), 'seed' from n;
    insert into message_recipients select printf('ttt-20261001-120000-%08x', i), p, t from n, (select 0 p, '${B!.teammateId}' t union all select 1, '${C!.teammateId}' union all select 2, '${D!.teammateId}');
    insert into receipts (message_id,recipient_id,state,mailbox_seq,enqueued_at) select r.message_id, r.teammate_id, 'unread', n.i+1, strftime('%Y-%m-%dT%H:%M:%fZ', 1790000000 + n.i/1000.0, 'unixepoch')
      from n join message_recipients r on r.message_id = printf('ttt-20261001-120000-%08x', n.i);
    update receipts set state = iif(mailbox_seq > ${String(total - unread)}, 'unread', 'acked'), read_at = iif(mailbox_seq > ${String(total - unread)}, null, enqueued_at),
      acked_at = iif(mailbox_seq > ${String(total - unread)}, null, enqueued_at) where message_id in (select id from messages where source_meta = 'seed');
    insert or replace into mailbox_sequences select teammate_id, ${String(total + 1)} from message_recipients group by teammate_id; commit;`)
  assert.deepEqual([{ ...db.prepare("pragma integrity_check").get() }, db.prepare("pragma foreign_key_check").all()], [{ integrity_check: "ok" }, []])
  db.close()
}

/** Sequential calls; returns sorted latencies' p50/p95/max in ms. */
async function percentiles(count: number, call: () => Promise<unknown>): Promise<{ p50: number; p95: number; max: number }> {
  const times: number[] = []
  for (let i = 0; i < count; i += 1) { const start = performance.now(); await call(); times.push(performance.now() - start) }
  return ((t) => ({ p50: t[Math.floor(count / 2)]!, p95: t[Math.floor(count * 0.95)]!, max: t.at(-1)! }))(times.sort((x, y) => x - y))
}

test("ACC-35 history growth, unread backlog, twelve writers and a held reader keep plans indexed, WAL moving and history intact", { timeout: 600_000 }, async() => {
  const home = await tempHome()
  const path = join(home, "ttt.sqlite")
  openWriter(path).close()
  const results: Record<string, unknown> = { host: { cpus: cpus().length, model: cpus()[0]?.model, memory: totalmem(), node: process.version } }
  let store = { incarnation: "", configRevision: "" }
  const head = () => ({ v: 1, inputVersion: 1, resultVersion: 1, requestId: randomUUID(), ...store, caller: { mode: "explicit" } })
  const query = (op: string, input: object): ApiCall => ({ type: "query", query: { v: 1, queryVersion: 1, callId: randomUUID(), incarnation: store.incarnation, op, input } as never })
  const read = (actor = B!, max = 10, latest = false) => ({ ...head(), op: "read", input: { actor, max, latest, only: null, audit: null } })
  const message = (target: typeof B, body: string) => ({ ...head(), op: "send", input: { actor: A, targets: [target], body, subject: null, priority: "normal", replyExpected: false, replaceKey: null, ttlSeconds: null, audit: null } })
  const start = async(): Promise<DaemonConnection> => {
    const started = status(await ttt(home, "daemon", "start"))
    store = { incarnation: started.application.incarnation ?? "", configRevision: started.configRevision }
    return DaemonConnection.open(home)
  }
  const ro = (query: string): Record<string, unknown>[] => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare(query).all() } finally { db.close() } }
  const stats = (): unknown => ro("select name, sum(pgsize) bytes, sum(payload) payload from dbstat group by name order by bytes desc")
  try {
    let replay: { request: object; result: string } | null = null
    for (const [total, unread] of [[0, 20], [10_000, 20], [100_000, 20], [100_000, 2_000], [100_000, 20_000]] as const) {
      shape(path, total + unread, unread)
      const ready = performance.now()
      const api = await start()
      const point = { startupMs: performance.now() - ready, file: await size(path), tables: stats(),
        peek: await percentiles(20, () => api.call(query("peek", { actor: B, max: 10, latest: false, only: null, from: null, headersOnly: false, after: null }))),
        inbox: await percentiles(20, () => api.call(query("inbox", { actor: B }))),
        notices: await percentiles(20, () => api.call(query("notices", { bindings: BINDINGS, max: 100 }))),
        read: await percentiles(2, () => api.call({ type: "execute", request: read(C) as never })),
        daemonPeakKb: await Promise.all((await pids(home)).map(async(pid) => /VmHWM:\s+(\d+)/.exec(await readFile(`/proc/${String(pid)}/status`, "utf8").catch(() => ""))?.[1])) }
      for (const value of [point.peek, point.inbox, point.notices, point.read]) assert.ok(value.max < 5_000, "SPEC five-second response budget")
      if (replay === null) {
        const request = read(D, 5)
        replay = { request, result: JSON.stringify(((await api.call({ type: "execute", request: request as never })) as Extract<ApiOutcome, { kind: "result" }>).result) }
      }
      results[`${String(total)}+${String(unread)}`] = point
      api.close()
      assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    }

    // Query plans of the product statements, captured from Board on a stopped copy (the daemon runs the same modules).
    await copyFile(path, join(home, "plans.sqlite"))
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare")
    const writer = openWriter(join(home, "plans.sqlite"))
    const mail = new MailboxOperations(writer, { configRevision: store.configRevision })
    for (const [op, input] of [["notices", { bindings: BINDINGS, max: 100 }], ["inbox", { actor: B }]] as const) {
      mail.query((query(op, input) as { query: object }).query, undefined, { clock: { bootId: "b", uptimeMs: 0, wallMs: Date.now() }, socket: "s", live: [] })
    }
    mail.execute(read(B, 10, true))
    mail.execute({ ...head(), op: "ack-all", input: { actor: C, note: null, audit: null, previousRequestId: null } })
    mail.settleExpired()
    const statements = new Set(spy.mock.calls.map(([sql]) => sql))
    vi.restoreAllMocks()
    const plans = [...statements].filter((sql) => /receipts|messages/.test(sql) && /^\s*(select|update|with)/i.test(sql))
      .map((sql) => ({ sql, plan: writer.read((tx) => tx.all(`explain query plan ${sql}`)).map((row) => (row as { detail: string }).detail) }))
    writer.close()
    results["plans"] = plans
    const eligible = plans.filter((item) => /r\.state='unread'/.test(item.sql))
    assert.ok(eligible.length >= 2, "consume and notices statements captured")
    for (const item of eligible) assert.ok(!item.plan.some((detail) => /^SCAN (r|receipts)\b/.test(detail)), `recipient-scoped plan scans receipts: ${item.plan.join("; ")}`)

    // Twelve writers (four 1 MiB, eight 500-byte, 300 sends) while one reader holds a snapshot, then release.
    const api = await start()
    const counts = () => ro("select (select count(*) from messages) m, (select count(*) from receipts where state='acked') acked, (select count(*) from operation_results) results")[0] as { m: number; acked: number }
    const before = counts()
    const held = new DatabaseSync(path, { readOnly: true })
    held.exec("begin; select count(*) from messages;")
    const walBefore = await size(`${path}-wal`)
    const callers = await Promise.all(Array.from({ length: 12 }, () => DaemonConnection.open(home)))
    const outcomes = { committed: 0, busy: 0, other: [] as string[], latency: [] as number[] }
    await Promise.all(callers.map(async(caller, index) => {
      for (let i = 0; i < 25; i += 1) {
        const begin = performance.now()
        const outcome = await caller.call({ type: "execute", request: message(index < 4 ? B : C, (index < 4 ? "x" : "y").repeat(index < 4 ? 1_000_000 : 500)) as never })
        outcomes.latency.push(performance.now() - begin)
        if (outcome.kind === "result" || (outcome.kind === "error" && outcome.code === "BUSY")) outcomes[outcome.kind === "result" ? "committed" : "busy"] += 1
        else outcomes.other.push(outcome.kind)
      }
    }))
    const walHeld = await size(`${path}-wal`)
    held.close()
    const twenty = async(): Promise<number> => { for (let i = 0; i < 20; i += 1) await api.call({ type: "execute", request: message(D, "after release") as never }); return size(`${path}-wal`) }
    const [walReleased, walReused] = [await twenty(), await twenty()]
    const big = await api.call({ type: "execute", request: read(B, 12, true) as never }) as Extract<ApiOutcome, { kind: "result" }>
    const selected = (big.result as { data: { items: unknown[]; remaining: number } }).data
    const again = await api.call({ type: "execute", request: replay!.request as never }) as Extract<ApiOutcome, { kind: "result" }>
    for (const caller of callers) caller.close()
    api.close()
    assert.deepEqual([outcomes.other, outcomes.committed + outcomes.busy], [[], 300])
    assert.ok(walHeld > walBefore && walReused <= walReleased, `WAL grows while held, then is reused: ${String([walBefore, walHeld, walReleased, walReused])}`)
    assert.ok(selected.items.length < 12 && selected.remaining > 0, "1 MiB bodies stop at the 8 MiB result cap and report the remainder")
    assert.deepEqual([again.outcome, JSON.stringify(again.result)], ["replay", replay!.result], "pre-load read replays byte-identically")
    const after = counts()
    assert.deepEqual([after.m, after.acked], [before.m + outcomes.committed + 40, before.acked], "no history row removed or rewritten")
    assert.equal((await ttt(home, "daemon", "stop")).code, 0)
    results["mixed"] = { ...outcomes, latency: undefined, p95: outcomes.latency.sort((x, y) => x - y)[285], max: outcomes.latency.at(-1),
      wal: { walBefore, walHeld, walReleased, walReused, stopped: await size(`${path}-wal`) }, file: await size(path), tables: stats(), counts: { before, after }, capped: selected.items.length }
  } finally {
    await mkdir(OUT, { recursive: true })
    await writeFile(join(OUT, "result.json"), JSON.stringify(results, null, 2))
    await dispose(home)
  }
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { lstat, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Writable } from "node:stream"
import { test } from "vitest"

import { canonicalJson } from "@ttt/board"
import { executeDurably } from "../src/client/invoke.ts"
import { RecoveryOutput } from "../src/client/output.ts"
import { RecoveryStore } from "../src/client/recovery.ts"
import { DaemonConnection } from "../src/client/connection.ts"
import { dispose, seededHome, send, status, ttt } from "./fixtures/daemon.ts"

type Show = { local: { kind: string; reason?: string }; server: { kind: string; current?: string } }

test("saved envelopes survive lost output, list/show never dispatch, and retry replays the exact result once", async() => {
  const { home, incarnation } = await seededHome()
  try {
    const recovery = await RecoveryStore.open(home)
    const old = await recovery.publish(send({ incarnation: randomUUID(), configRevision: "a".repeat(64) }, "old"))
    const invalid = await recovery.publish(send({ incarnation, configRevision: "a".repeat(64) }, "broken"))
    const invalidPath = join(home, "recovery", incarnation, `${invalid.request.requestId}.json`)
    await writeFile(invalidPath, `${invalid.text} `)
    const listed = await ttt(home, "recover", "list")
    assert.equal((JSON.parse(listed.stdout) as { items: unknown[] }).items.length, 2)
    const offline = JSON.parse((await ttt(home, "recover", "show", old.request.requestId)).stdout) as Show
    assert.deepEqual([offline.local.kind, offline.server.kind], ["pending", "unavailable"])
    assert.equal((await ttt(home, "recover", "retry", randomUUID())).code, 2)
    await assert.rejects(lstat(join(home, "run", "ttt.sock")), "list/show/unknown retry start no daemon")

    const store = { incarnation, configRevision: status(await ttt(home, "daemon", "start")).configRevision }
    const request = send(store, "\uFEFFsaved body")
    const lost = await DaemonConnection.open(home)
    const closed = new RecoveryOutput(new Writable({ write(_chunk, _encoding, done) { done(new Error("stdout closed")) } }))
    await assert.rejects(executeDurably({ store: recovery, connection: lost, output: closed, request }), /not delivered; recovery record retained/)
    closed.close()
    lost.close()
    const path = join(home, "recovery", incarnation, `${request.requestId}.json`)
    assert.equal(await readFile(path, "utf8"), canonicalJson(request), "lost output keeps the exact canonical envelope")
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(join(home, "recovery"))).mode & 0o777, 0o700)
    await assert.rejects(recovery.publish({ ...request, input: { ...request.input, body: "other" } }))
    assert.equal(await readFile(path, "utf8"), canonicalJson(request), "a second publication never replaces the first")

    const facts = (): string => {
      const db = new DatabaseSync(join(home, "ttt.sqlite"), { readOnly: true })
      try { return JSON.stringify([db.prepare("select * from receipts").all(), db.prepare("select request_id, result from operation_results").all(), db.prepare("select write_count from store_meta").get()]) } finally { db.close() }
    }
    const before = facts()
    const shown = JSON.parse((await ttt(home, "recover", "show", request.requestId)).stdout) as Show
    assert.deepEqual([shown.local.kind, shown.server.kind], ["pending", "retained"])
    const mismatch = JSON.parse((await ttt(home, "recover", "show", old.request.requestId)).stdout) as Show
    assert.deepEqual([mismatch.server.kind, mismatch.server.current], ["incarnation-mismatch", incarnation])
    const corrupt = JSON.parse((await ttt(home, "recover", "show", invalid.request.requestId)).stdout) as Show
    assert.deepEqual([corrupt.local.kind, corrupt.server.kind], ["invalid", "not-queried"])
    assert.equal(facts(), before, "show changes nothing")

    const refused = await ttt(home, "recover", "retry", old.request.requestId)
    assert.notEqual(refused.code, 0, "an old-incarnation envelope never executes")
    const retried = await ttt(home, "recover", "retry", request.requestId)
    assert.equal(retried.code, 0, retried.stderr)
    const line = JSON.parse(retried.stdout) as { outcome: string; result: { data: { message: { body: { text: string } } } } }
    assert.equal(line.outcome, "replay")
    assert.equal(line.result.data.message.body.text, "\uFEFFsaved body")
    assert.equal(facts(), before, "replay adds no effects")
    const left = (await recovery.list()).items.map((item) => `${item.condition}:${item.requestId ?? ""}`).sort()
    assert.deepEqual(left, ["invalid:", `pending:${old.request.requestId}`, "staging:"], "retry removes only its envelope; invalid and staging records stay")
    assert.equal(await readFile(invalidPath, "utf8"), `${invalid.text} `, "invalid records stay diagnosable")
  } finally { await dispose(home) }
})

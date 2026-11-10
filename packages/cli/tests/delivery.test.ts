/**
 * Secondary delivery primitives on a real private tmux server: exact-pane routing across same-named
 * sessions, GUI suppression, dead/lost targets, revalidation before paste, and abortable cancellation.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { afterAll, test } from "vitest"

import { DEFAULT_TMUX_OPTIONS, Tmux, TmuxError, TmuxFailure, createRunner } from "@ttt/tmux"
import type { TmuxOptions } from "@ttt/tmux"
import { Delivery, DeliveryKind, DeliveryStaleError } from "../src/daemon/delivery.ts"

const exec = promisify(execFile)
const SERVERS: string[] = []
const TIMING = { sampleMs: 10, samples: 2, capMs: 500 }
const options: TmuxOptions = { ...DEFAULT_TMUX_OPTIONS, inputSettleMs: 0, postPasteMs: 10, enterPresses: 1, postSendMs: 10 }

afterAll(async() => {
  for (const socket of SERVERS) await raw(socket, "kill-server").catch(() => undefined)
})

async function raw(socket: string, ...args: string[]): Promise<string> {
  return (await exec("tmux", ["-L", socket, ...args])).stdout
}

/** Session A and B both own a window called MAIN, so a name can never choose the seat. */
async function twinServer(name: string): Promise<{ socket: string; tmux: Tmux; a: string; b: string }> {
  const socket = `ttt-delivery-${process.pid}-${name}`
  SERVERS.push(socket)
  await raw(socket, "-f", "/dev/null", "new-session", "-d", "-s", "A", "-n", "MAIN", "-x", "80", "-y", "24", "sh")
  await raw(socket, "new-session", "-d", "-s", "B", "-n", "MAIN", "-x", "80", "-y", "24", "sh")
  return {
    socket,
    tmux: new Tmux(options, createRunner({ socket })),
    a: (await raw(socket, "display-message", "-p", "-t", "A:MAIN", "#{pane_id}")).trim(),
    b: (await raw(socket, "display-message", "-p", "-t", "B:MAIN", "#{pane_id}")).trim(),
  }
}

async function screenOf(socket: string, pane: string): Promise<string> {
  return raw(socket, "capture-pane", "-p", "-t", pane)
}

test("delivery pastes only into the exact prepared pane, not the same-named seat", async() => {
  const { socket, tmux, a, b } = await twinServer("route")
  const delivery = new Delivery(tmux, TIMING)
  const prepared = await delivery.prepare(a)
  assert.equal(prepared.kind, DeliveryKind.Ready)
  assert.equal(prepared.evidence.pane.id, a)
  await delivery.deliver(prepared, "DELIVERY-MARK-A")
  await sleep(100)
  assert.match(await screenOf(socket, a), /DELIVERY-MARK-A/)
  assert.doesNotMatch(await screenOf(socket, b), /DELIVERY-MARK-A/)
})

test("a GUI seat is suppressed and never receives a paste", async() => {
  const { socket, tmux, a } = await twinServer("gui")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "set-option", "-p", "-t", a, "@ttt_gui", "1")
  const prepared = await delivery.prepare(a)
  assert.equal(prepared.kind, DeliveryKind.Gui)
  await delivery.deliver(prepared, "DELIVERY-MARK-GUI")
  await sleep(50)
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY-MARK-GUI/)
})

test("a dead pane refuses the paste and an absent pane refuses preparation", async() => {
  const { socket, tmux, a } = await twinServer("dead")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "set-option", "-p", "-t", a, "remain-on-exit", "on")
  await raw(socket, "send-keys", "-t", a, "exit", "Enter")
  await sleep(150)
  const prepared = await delivery.prepare(a)
  await assert.rejects(delivery.deliver(prepared, "DELIVERY-MARK-DEAD"), (error: unknown) => {
    assert.ok(error instanceof TmuxError)
    assert.equal(error.code, TmuxFailure.PaneDead)
    return true
  })
  await raw(socket, "kill-pane", "-t", a)
  await assert.rejects(delivery.prepare(a), /not in the verified inventory/)
})

test("a seat that moves after preparation refuses the paste", async() => {
  const { socket, tmux, a } = await twinServer("stale")
  const delivery = new Delivery(tmux, TIMING)
  await raw(socket, "new-window", "-d", "-t", "A:", "-n", "SPARE", "sh")
  const spareWindow = (await raw(socket, "display-message", "-p", "-t", "A:SPARE", "#{window_id}")).trim()
  const prepared = await delivery.prepare(a)
  await raw(socket, "join-pane", "-s", a, "-t", spareWindow)
  await assert.rejects(delivery.deliver(prepared, "DELIVERY-MARK-STALE"), (error: unknown) => {
    assert.ok(error instanceof DeliveryStaleError)
    return true
  })
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY-MARK-STALE/)
})

test("an aborted preparation stops before the paste", async() => {
  const { socket, tmux, a } = await twinServer("abort")
  const delivery = new Delivery(tmux, { sampleMs: 50, samples: 100, capMs: 5_000 })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(delivery.prepare(a, controller.signal), (error: unknown) => {
    assert.equal((error as Error).name, "AbortError")
    return true
  })
  await sleep(50)
  assert.doesNotMatch(await screenOf(socket, a), /DELIVERY/)
})

test("a missing tmux executable surfaces as a delivery failure", async() => {
  const tmux = new Tmux(options, async() => {
    throw Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" })
  })
  await assert.rejects(new Delivery(tmux, TIMING).prepare("%0"), (error: unknown) => {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOENT")
    return true
  })
})

import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import type { DeliveryAttempt } from "@ttt/board"

type DeliveryWake = NonNullable<DeliveryAttempt["wake"]>

const POLL_MS = 100

/**
 * Claude trigger-file wake (SPEC wake routes): write `<TTT_HOME>/wake/<session_id>`, whose `FileChanged`
 * `asyncRewake` hook runs `ttt hook claude --wake`. Only that hook's `.fired` record accepts; the old record is
 * deleted first so it never counts. The hook prints its own notice, so `_text` is unused.
 * ponytail: acceptance waits within the route deadline only; a later `.fired` does not count, and the
 * fallback paste can repeat the notice. Add a check at the next claim if lab runs show late hooks.
 */
export async function claudeWake(wake: DeliveryWake, _text: string, signal: AbortSignal): Promise<void> {
  const { trigger } = JSON.parse(wake.route) as { trigger?: unknown }
  if (typeof trigger !== "string") throw new Error("no Claude trigger path")
  const fired = `${trigger}.fired`
  await rm(fired, { force: true })
  await mkdir(dirname(trigger), { recursive: true })
  await writeFile(trigger, `${new Date().toISOString()}\n`)
  try {
    while (!existsSync(fired)) await sleep(POLL_MS, undefined, { signal })
  } catch(error) {
    throw new Error("the Claude wake hook did not confirm", { cause: error })
  }
}

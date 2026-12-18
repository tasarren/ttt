import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { NAME_RE, RuntimeBindingKind, wakePath } from "@ttt/core"

import { WakeOutcome } from "./adapter.ts"
import type { HarnessAdapter, TitleRequest, WakeRequest } from "./adapter.ts"

const POLL_MS = 100

/** The Claude marker a join leaves; the next UserPromptSubmit hook sets the title, as only a hook can. */
export function claudeTitleMarker(home: string, chat: string): string {
  return wakePath(home, `claude-${chat}.title`)
}

/**
 * Claude: the wake hook reads the mail itself, so the wake carries a notice only.
 * Writes `<TTT_HOME>/wake/<session_id>`, whose `FileChanged` `asyncRewake` hook runs `ttt hook claude --wake`.
 * Only that hook's `.fired` record accepts; the old record is deleted first so it never counts.
 * ponytail: acceptance waits within the route deadline only; a later `.fired` does not count.
 */
export class ClaudeHarness implements HarnessAdapter {
  readonly kind = RuntimeBindingKind.Claude
  readonly carriesBodies = false

  async wake({ wake, signal }: WakeRequest): Promise<WakeOutcome> {
    const { trigger } = JSON.parse(wake.route) as { trigger?: unknown }
    if (typeof trigger !== "string") throw new Error("no Claude trigger path")
    const firedRecord = `${trigger}.fired`
    await rm(firedRecord, { force: true })
    await mkdir(dirname(trigger), { recursive: true })
    await writeFile(trigger, `${new Date().toISOString()}\n`)
    try {
      while (!existsSync(firedRecord)) await sleep(POLL_MS, undefined, { signal })
    } catch(error) {
      throw new Error("the Claude wake hook did not confirm", { cause: error })
    }
    return WakeOutcome.Accepted
  }

  async title({ settings, chat, teammate, now }: TitleRequest): Promise<string | undefined> {
    if (!NAME_RE.test(chat)) return undefined
    await mkdir(wakePath(settings.home), { recursive: true })
    await writeFile(claudeTitleMarker(settings.home, chat), `${JSON.stringify({ name: teammate, at: now.toISOString() })}\n`)
    return undefined
  }
}

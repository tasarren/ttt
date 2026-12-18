import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { NAME_RE, RuntimeBindingKind, wakePath } from "@ttt/core"
import type { BindingRef, Settings } from "@ttt/core"

import {
  END_HOOK_TIMEOUT_SECONDS,
  HOOK_TIMEOUT_SECONDS,
  WakeOutcome,
  chatTitle,
} from "../adapter.ts"
import type {
  HarnessAdapter,
  HarnessSetupTarget,
  TitleRequest,
  WakeRequest,
} from "../adapter.ts"
import { editHooks, hookEntry } from "../setup-editor.ts"

const POLL_MS = 100

const CLAUDE_HOOKS = [
  hookEntry("UserPromptSubmit", "ttt hook claude"),
  hookEntry("SessionStart", "ttt hook claude --watch"),
  hookEntry("FileChanged", "ttt hook claude --wake", HOOK_TIMEOUT_SECONDS, true),
  hookEntry("SessionEnd", "ttt hook claude --end", END_HOOK_TIMEOUT_SECONDS),
]

/** The Claude marker a join leaves; the next UserPromptSubmit hook sets the title, as only a hook can. */
export function claudeTitleMarker(home: string, chat: string): string {
  return wakePath(home, `claude-${chat}.title`)
}

/**
 * Removes Claude wake trigger, `.fired` record, and pending title marker for `chatId`.
 */
async function removeClaudeChatFiles(home: string, chatId: string): Promise<void> {
  if (!NAME_RE.test(chatId)) return
  for (const name of [chatId, `${chatId}.fired`, `claude-${chatId}.title`]) {
    await rm(wakePath(home, name), { force: true })
  }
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

  readonly setupTarget: HarnessSetupTarget = {
    userFolder: (paths) => join(paths.home, ".claude"),
    target: (project, paths) => ({
      path: join(project ? paths.cwd : paths.home, ".claude", "settings.json"),
      jsonc: false,
    }),
    edit: (target, remove) => editHooks(target, CLAUDE_HOOKS, remove),
    afterRemove: async(home) => {
      await rm(wakePath(home), { recursive: true, force: true })
    },
  }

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

  async discoverRoute(settings: Settings, chat: string): Promise<Record<string, string> | null> {
    // The chat ID names a file; refuse anything that could leave the wake folder.
    return NAME_RE.test(chat) ? { trigger: wakePath(settings.home, chat) } : null
  }

  async title({ settings, chat, teammate, now }: TitleRequest): Promise<string | undefined> {
    if (!NAME_RE.test(chat)) return undefined
    await mkdir(wakePath(settings.home), { recursive: true })
    await writeFile(
      claudeTitleMarker(settings.home, chat),
      `${JSON.stringify({ name: teammate, at: now.toISOString() })}\n`,
    )
    return undefined
  }

  /**
   * Consumes the pending title marker left by a join for `chat`.
   * Returns the formatted title when `oldTitle` does not already start with `teammate-`.
   */
  async consumeTitleMarker(home: string, chat: string, oldTitle: string): Promise<string | undefined> {
    const marker = claudeTitleMarker(home, chat)
    const raw = await readFile(marker, "utf8").catch(() => undefined)
    if (raw === undefined) return undefined
    await rm(marker, { force: true })
    const { name, at } = JSON.parse(raw) as { name?: unknown; at?: unknown }
    if (typeof name !== "string" || typeof at !== "string") return undefined
    return chatTitle(name, oldTitle, new Date(at))
  }

  async onJoined(
    settings: Settings,
    chat: string,
    replacedBindings: readonly BindingRef[],
    changed: boolean,
  ): Promise<void> {
    if (!changed) return
    for (const replaced of replacedBindings) {
      if (replaced.kind !== this.kind) continue
      if (replaced.descriptor === chat) continue
      await removeClaudeChatFiles(settings.home, replaced.descriptor)
    }
  }

  async onLeft(settings: Settings, binding: BindingRef): Promise<void> {
    if (binding.kind !== this.kind) return
    await removeClaudeChatFiles(settings.home, binding.descriptor)
  }
}

import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"

import { RuntimeBindingKind, errorMessage } from "@ttt/core"
import type { Settings } from "@ttt/core"

import { TITLE_TIMEOUT_MS, WakeOutcome, chatTitle, routeField } from "../adapter.ts"
import type {
  HarnessAdapter,
  HarnessSetupTarget,
  TitleRequest,
  WakeRequest,
} from "../adapter.ts"
import { editHooks, hookEntry } from "../setup-editor.ts"
import { codexControl, codexSocket } from "./codex-control.ts"

const execFileAsync = promisify(execFile)

const CODEX_HOOKS = [
  hookEntry("UserPromptSubmit", "ttt hook codex"),
  hookEntry("SessionStart", "ttt hook codex --start"),
]

/**
 * Codex: start or steer a turn over the app-server control socket; when that fails, fall back to `codex queue`.
 * A busy thread gets a normal wake queued instead of interrupted.
 */
export class CodexHarness implements HarnessAdapter {
  readonly kind = RuntimeBindingKind.Codex
  readonly carriesBodies = true

  readonly setupTarget: HarnessSetupTarget = {
    userFolder: (paths) => paths.codexHome,
    target: (project, paths) => ({
      path: join(project ? join(paths.cwd, ".codex") : paths.codexHome, "hooks.json"),
      jsonc: false,
    }),
    edit: (target, remove) => editHooks(target, CODEX_HOOKS, remove),
    trustHint: "run /hooks in Codex once to trust the TTT hook",
  }

  async wake({ wake, text, urgent, signal }: WakeRequest): Promise<WakeOutcome> {
    const route = JSON.parse(wake.route) as Record<string, string>
    const codexHome = routeField(route, "codexHome", this.kind)
    const cwd = routeField(route, "cwd", this.kind)
    const socket = codexSocket(codexHome)
    const socketStat = await stat(socket).catch(() => null)
    if (!socketStat?.isSocket()) throw new Error(`no Codex app-server control socket at ${socket}`)
    try {
      if (await this.startTurn(socket, wake.chat, cwd, text, urgent, signal)) return WakeOutcome.Accepted
    } catch(error) {
      if (signal.aborted) throw error
      process.stderr.write(`ttt: codex turn/start failed (${errorMessage(error)}); queueing the wake\n`)
    }
    await this.queue(codexHome, cwd, wake.chat, text, signal)
    return WakeOutcome.Accepted
  }

  async discoverRoute(settings: Settings): Promise<Record<string, string> | null> {
    return { codexHome: settings.routeHomes.codexHome, cwd: process.cwd() }
  }

  async title({ settings, chat, teammate, now }: TitleRequest): Promise<string | undefined> {
    const socket = codexSocket(settings.routeHomes.codexHome)
    return codexControl(socket, AbortSignal.timeout(TITLE_TIMEOUT_MS), async(call) => {
      const read = await call("thread/read", { threadId: chat, includeTurns: false }) as { thread?: { name?: unknown } } | undefined
      const oldTitle = typeof read?.thread?.name === "string" ? read.thread.name : ""
      const title = chatTitle(teammate, oldTitle, now)
      if (title === undefined) return oldTitle
      await call("thread/name/set", { threadId: chat, name: title })
      return title
    })
  }

  async storedTitle(settings: Settings, chat: string): Promise<string | undefined> {
    try {
      const database = new DatabaseSync(join(settings.routeHomes.codexHome, "state_5.sqlite"), { readOnly: true })
      try {
        const statement = database.prepare("select title from threads where id = ?")
        const row = statement.get(chat) as { title?: unknown } | undefined
        return typeof row?.title === "string" ? row.title : undefined
      } finally {
        database.close()
      }
    } catch {
      // ponytail: a missing or newer schema shows no title; the label keeps teammate and harness.
      return undefined
    }
  }

  /** True when a turn started; false when the thread is busy and the wake is not urgent (queue instead). */
  private async startTurn(
    socket: string,
    chat: string,
    cwd: string,
    text: string,
    urgent: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    return codexControl(socket, signal, async(call) => {
      const read = await call("thread/read", { threadId: chat, includeTurns: false }) as {
        thread?: { status?: { type?: unknown } }
      } | undefined
      const status = read?.thread?.status?.type
      if (status === "active" && !urgent) return false
      if (status === "notLoaded") await call("thread/resume", { threadId: chat, cwd, excludeTurns: true })
      const started = await call("turn/start", { threadId: chat, input: [{ type: "text", text }] }) as {
        turn?: { id?: unknown }
      } | undefined
      if (typeof started?.turn?.id !== "string") throw new Error("turn/start returned no turn id")
      return true
    })
  }

  private async queue(codexHome: string, cwd: string, chat: string, text: string, signal: AbortSignal): Promise<void> {
    let stdout: string
    try {
      const environment = { ...process.env, CODEX_HOME: codexHome }
      ;({ stdout } = await execFileAsync("codex", ["queue", "--thread", chat, "--cd", cwd, "--message", text], { env: environment, signal }))
    } catch(error) {
      const failure = error as { code?: unknown; name?: string }
      const reason = failure.name === "AbortError" ? "codex queue timed out" : `codex queue failed (${String(failure.code)})`
      throw new Error(reason, { cause: error })
    }
    if (!stdout.includes("Queued message")) throw new Error("codex queue did not report a queued message")
  }
}

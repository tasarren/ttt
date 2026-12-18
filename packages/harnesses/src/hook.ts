import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { text as readStreamText } from "node:stream/consumers"

import { cliCommand } from "@ttt/cli-kit"
import type { CommandDef } from "@ttt/cli-kit"
import {
  CHAT_KINDS,
  CliEvent,
  NAME_RE,
  NATIVE_HARNESSES,
  RuntimeBindingKind,
  canonicalJson,
  errorMessage,
  outsideMarker,
  wakePath,
} from "@ttt/core"
import type {
  ActorRef,
  ChatKind,
  CommandContext,
  DirectoryDataV1,
  IdentityViewV1,
  MessagePriority,
  MessageViewV1,
  NoticesData,
  ObservedResultV1,
  RequestV1,
  RetainedResultV1,
} from "@ttt/core"

import type { ClaudeHarness } from "./claude/index.ts"
import type { HarnessRegistry } from "./registry.ts"

const HOOK_DEADLINE_MS = 15_000
const END_DEADLINE_MS = 2500
const NOTICE_BYTES = 8000
const NOTICE_THREADS = 50
const LABEL_CHARS = 200
const USAGE = `usage: ttt hook ${NATIVE_HARNESSES.join("|")} [--watch|--wake|--start|--end]`

/** Which unread mail makes a notice: any, only urgent (mid-turn), or urgent/reply-needed (turn end). */
const Show = { All: "all", Urgent: "urgent", Waking: "waking" } as const
type Show = (typeof Show)[keyof typeof Show]

const ChatLifecycleEvent = { Start: "start", End: "end" } as const
type ChatLifecycleEvent = (typeof ChatLifecycleEvent)[keyof typeof ChatLifecycleEvent]

interface ParsedHookInput {
  chat: string
  file?: unknown
  event?: unknown
  hookEventName?: unknown
  lastUserInput?: unknown
  sessionTitle?: unknown
}

const placeholderActor = (): ActorRef => ({ sessionId: randomUUID(), teammateId: randomUUID() })

/**
 * Owns the `ttt hook` `CommandDef` migrated from `packages/cli/src/commands/hook.ts`.
 * Strictly lazy: checks `existsSync(join(ctx.settings.home, "ttt.sqlite"))` and outside markers
 * before ever calling `ctx.connect?.()`, so store-less homes and unjoined chats never start a daemon.
 */
export class HookRunner {
  private readonly registry: HarnessRegistry
  private readonly claude: ClaudeHarness
  private readonly metadata = new WeakMap<NonNullable<CommandContext["client"]>, Promise<{ incarnation: string; configRevision: string }>>()

  constructor(registry: HarnessRegistry, claude: ClaudeHarness) {
    this.registry = registry
    this.claude = claude
  }

  readonly command: CommandDef = {
    name: "hook",
    build: (scope) => cliCommand("hook", USAGE, "Emit a receipt-neutral unread-mail notice for a harness hook")
      .allowUnknownOption(true)
      .allowExcessArguments(true)
      .argument("[args...]")
      .action(async(args: string[]) => {
        await scope(async(ctx) => {
          await this.run(args, ctx)
        })
      }),
  }

  async run(argv: string[], ctx: CommandContext): Promise<void> {
    const deadline = argv[1] === "--end" ? END_DEADLINE_MS : HOOK_DEADLINE_MS
    const timer = setTimeout(() => {
      ctx.stderr.write(`ttt hook: no answer within ${deadline} ms\n`)
      process.exitCode = 0
    }, deadline)
    timer.unref()
    process.exitCode = 0
    try {
      const [harness, ...rest] = argv
      if (!(NATIVE_HARNESSES as readonly (string | undefined)[]).includes(harness)) {
        throw new Error(USAGE)
      }
      const kind = harness as ChatKind
      const mode = rest[0]?.startsWith("--") === true ? rest[0] : undefined
      const args = mode === undefined ? rest : rest.slice(1)
      const input = kind === RuntimeBindingKind.OpenCode
        ? { chat: args[0]?.trim() ?? "", sessionTitle: args[1] }
        : parseHookInput(ctx.stdin === process.stdin && process.stdin.isTTY ? "" : await readStreamText(ctx.stdin))
      const { chat } = input
      const home = ctx.settings.home
      const trigger = NAME_RE.test(chat) ? wakePath(home, chat) : ""

      if (mode === "--watch") {
        if (trigger === "") return
        await mkdir(wakePath(home), { recursive: true })
        ctx.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", watchPaths: [trigger] } })}\n`)
        await this.handleChatEvent(ctx, kind, chat, ChatLifecycleEvent.Start, input.sessionTitle)
        return
      }
      if (mode === "--start") {
        await this.handleChatEvent(ctx, kind, chat, ChatLifecycleEvent.Start, input.sessionTitle)
        return
      }
      if (mode === "--end") {
        await this.handleChatEvent(ctx, kind, chat, ChatLifecycleEvent.End, undefined)
        return
      }
      if (mode === "--wake") {
        if (trigger === "" || input.file !== trigger || input.event === "unlink") return
        const found = await this.wakeRead(ctx, chat)
        if (found === "") return
        await writeFile(`${trigger}.fired`, `${new Date().toISOString()}\n`)
        ctx.stderr.write(found)
        process.exitCode = 2
        return
      }
      if (kind === RuntimeBindingKind.Antigravity) {
        const answer = NAME_RE.test(chat) ? await this.antigravity(ctx, input, chat) : {}
        ctx.stdout.write(`${JSON.stringify(answer)}\n`)
        return
      }

      const found = await this.notice(
        ctx,
        kind,
        chat,
        true,
        true,
        kind === RuntimeBindingKind.OpenCode ? Show.Urgent : Show.All,
      )
      const title = kind === RuntimeBindingKind.Claude && NAME_RE.test(chat)
        ? await this.claude.consumeTitleMarker(home, chat, typeof input.sessionTitle === "string" ? input.sessionTitle : "")
        : undefined
      if (title !== undefined) {
        const output = {
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            sessionTitle: title,
            ...(found === "" ? {} : { additionalContext: found }),
          },
        }
        ctx.stdout.write(`${JSON.stringify(output)}\n`)
      } else if (found !== "") {
        ctx.stdout.write(found)
      }
    } catch(error) {
      ctx.stderr.write(`ttt hook: ${errorMessage(error)}\n`)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Returns `false` when no store exists, so the caller never invokes `ctx.connect()`. */
  private hasStore(ctx: CommandContext): boolean {
    return existsSync(join(ctx.settings.home, "ttt.sqlite"))
  }

  private async ensureConnected(ctx: CommandContext): Promise<boolean> {
    if (ctx.client !== null) return true
    if (ctx.connect === undefined) return false
    await ctx.connect()
    return true
  }

  private async liveMeta(ctx: CommandContext): Promise<{ incarnation: string; configRevision: string }> {
    const client = ctx.client
    if (client === null) throw new Error("daemon client unavailable")
    let pending = this.metadata.get(client)
    if (pending === undefined) {
      pending = client.status().then((status) => {
        if (status.application.kind !== "ready") {
          throw new Error(`daemon application unavailable: ${status.application.code}`)
        }
        return {
          incarnation: status.application.incarnation,
          configRevision: ctx.snapshot?.configRevision ?? status.configRevision,
        }
      })
      this.metadata.set(client, pending)
    }
    return pending
  }

  private async queryStore<T>(
    ctx: CommandContext,
    query:
      | { op: "directory"; input: { session: string | null } }
      | { op: "notices"; input: { bindings: string[]; max: number } }
      | { op: "last-chat"; input: { kind: ChatKind; descriptor: string } },
  ): Promise<T> {
    if (ctx.client === null) throw new Error("daemon client unavailable")
    const meta = await this.liveMeta(ctx)
    const observed: ObservedResultV1 = await ctx.client.query({
      v: 1,
      queryVersion: 1,
      callId: randomUUID(),
      incarnation: meta.incarnation,
      ...query,
    })
    return observed.data as T
  }

  private async execute(
    ctx: CommandContext,
    payload: Omit<RequestV1, "v" | "inputVersion" | "resultVersion" | "requestId" | "incarnation" | "configRevision" | "caller">,
  ): Promise<{ result: RetainedResultV1; bodies: Map<string, Buffer> }> {
    if (ctx.client === null) throw new Error("daemon client unavailable")
    const meta = await this.liveMeta(ctx)
    const request = {
      v: 1,
      inputVersion: 1,
      resultVersion: 1,
      requestId: randomUUID(),
      incarnation: meta.incarnation,
      configRevision: meta.configRevision,
      caller: { mode: "explicit" },
      ...payload,
    } as RequestV1
    const bodies = new Map<string, Buffer>()
    const reply = await ctx.client.execute(request, (messageId, bytes) => {
      const previous = bodies.get(messageId)
      bodies.set(messageId, previous === undefined ? bytes : Buffer.concat([previous, bytes]))
    })
    return { result: reply.result, bodies }
  }

  private async notice(
    ctx: CommandContext,
    harness: ChatKind,
    chat: string,
    prompt: boolean,
    rejoin: boolean,
    show: Show,
  ): Promise<string> {
    if (!this.hasStore(ctx)) return ""
    if (chat === "" && ctx.settings.currentPane === undefined) return ""
    const outside = NAME_RE.test(chat) ? outsideMarker(ctx.settings.home, harness, chat) : ""
    if (outside !== "" && existsSync(outside)) return ""
    if (!await this.ensureConnected(ctx)) return ""

    let directory = await this.queryStore<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    let binding = chat !== ""
      ? directory.bindings.find((item) => item.kind === harness && item.descriptor === chat)
      : this.findTmuxBinding(directory, ctx)

    if (binding === undefined && rejoin && outside !== "" && (CHAT_KINDS as readonly string[]).includes(harness)) {
      if (await this.resumeChat(ctx, harness, chat) === null) {
        await mkdir(wakePath(ctx.settings.home), { recursive: true })
        await writeFile(outside, "")
        return ""
      }
      directory = await this.queryStore<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
      binding = directory.bindings.find((item) => item.kind === harness && item.descriptor === chat)
    }
    if (binding === undefined) return ""

    const { bindings: [result] } = await this.queryStore<NoticesData>(ctx, {
      op: "notices",
      input: { bindings: [binding.id], max: NOTICE_THREADS },
    })
    const active = result?.state === "active" ? result : undefined
    const joined = harness === RuntimeBindingKind.OpenCode && active !== undefined
      ? `ttt: joined as ${noticeLabel(active.actor)}\n`
      : ""
    const due = active === undefined
      ? 0
      : show === Show.Urgent
        ? active.urgent
        : show === Show.Waking
          ? active.waking
          : active.eligible
    const mail = joined + (active !== undefined && due > 0 ? renderNotice(active) : "")
    const sessionId = directory.teammates.find((item) => item.id === binding.teammateId)?.sessionId
    if (!prompt || sessionId === undefined) return mail

    const warningsText = await this.loadWarnings(ctx, { sessionId, teammateId: binding.teammateId }, binding.id, NOTICE_BYTES - Buffer.byteLength(mail))
    return mail + warningsText
  }

  private findTmuxBinding(directory: DirectoryDataV1, ctx: CommandContext): DirectoryDataV1["bindings"][number] | undefined {
    let teammateId = ctx.actor?.teammateId
    if (teammateId === undefined) {
      const sessionName = (ctx.claim?.session ?? ctx.session).toLowerCase()
      const teammateName = (ctx.claim?.teammate ?? ctx.senderName).toLowerCase()
      if (sessionName !== "" && teammateName !== "") {
        const session = directory.sessions.find((item) => item.key === sessionName)
        const teammate = session === undefined
          ? undefined
          : directory.teammates.find((item) => item.sessionId === session.id && item.key === teammateName)
        teammateId = teammate?.id
      }
    }
    if (teammateId === undefined) return undefined
    return directory.bindings.find((item) => item.teammateId === teammateId && item.kind === "tmux")
  }

  private async loadWarnings(ctx: CommandContext, actor: ActorRef, bindingId: string, maxBytes: number): Promise<string> {
    if (!ctx.settings.wake.enabled || maxBytes <= 0) return ""
    const executed = await this.execute(ctx, {
      op: "warnings",
      input: { actor, warnSeconds: ctx.settings.wake.warnSeconds, bindingId, maxBytes },
    })
    const data = (executed.result as Extract<RetainedResultV1, { op: "warnings" }>).data
    if (data.warnings.length === 0) return ""
    return data.warnings
      .map((warning) => `ttt: could not wake ${warning.recipient.teammate} for ${warning.messageId}; it waits for ${warning.recipient.teammate}'s next prompt\n`)
      .join("")
  }

  private async wakeRead(ctx: CommandContext, chat: string): Promise<string> {
    if (!this.hasStore(ctx) || existsSync(outsideMarker(ctx.settings.home, RuntimeBindingKind.Claude, chat))) return ""
    if (!await this.ensureConnected(ctx)) return ""

    const directory = await this.queryStore<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
    const binding = directory.bindings.find((item) => item.kind === RuntimeBindingKind.Claude && item.descriptor === chat)
    const teammate = directory.teammates.find((item) => item.id === binding?.teammateId)
    const session = directory.sessions.find((item) => item.id === teammate?.sessionId)
    if (teammate === undefined || session === undefined) return ""

    const actor: ActorRef = { sessionId: session.id, teammateId: teammate.id }
    const executed = await this.execute(ctx, {
      op: "read",
      input: { actor, max: 1000, latest: false, only: null, audit: null },
    })
    const data = (executed.result as Extract<RetainedResultV1, { op: "read" }>).data
    if (data.items.length === 0) return ""
    return `${formatWakeBatch(data.items.map((item) => item.message), executed.bodies, session.name, data.remaining)}\n`
  }

  private async antigravity(ctx: CommandContext, input: ParsedHookInput, chat: string): Promise<object> {
    const folder = wakePath(ctx.settings.home)
    const stop = input.hookEventName === "Stop"
    const idle = join(folder, `antigravity-${chat}.idle`)
    if (!stop) await rm(idle, { force: true })
    const main = !stop && input.lastUserInput !== ""
    const found = await this.notice(ctx, RuntimeBindingKind.Antigravity, chat, main, main, stop ? Show.Waking : Show.Urgent)
    const last = join(folder, `antigravity-${chat}.last`)
    if (found === "") await rm(last, { force: true })
    const hash = createHash("sha256").update(found).digest("hex")
    const fresh = found !== "" && await readFile(last, "utf8").catch(() => "") !== hash
    if (fresh || stop) await mkdir(folder, { recursive: true })
    if (fresh) await writeFile(last, hash)
    if (stop) {
      if (fresh) return { decision: "continue", reason: found.trimEnd() }
      await writeFile(idle, `${new Date().toISOString()}\n`)
      return {}
    }
    return fresh ? { injectSteps: [{ systemMessage: { systemMessage: found.trimEnd() } }] } : {}
  }

  private async handleChatEvent(
    ctx: CommandContext,
    harness: ChatKind,
    chat: string,
    event: ChatLifecycleEvent,
    rawTitle: unknown,
  ): Promise<void> {
    if (!NAME_RE.test(chat) || !this.hasStore(ctx)) return
    if (event === ChatLifecycleEvent.Start) {
      await rm(outsideMarker(ctx.settings.home, harness, chat), { force: true })
    }
    if (!await this.ensureConnected(ctx)) return

    let teammate: IdentityViewV1 | null = null
    if (event === ChatLifecycleEvent.Start) {
      teammate = await this.resumeChat(ctx, harness, chat)
    } else if (harness === RuntimeBindingKind.Claude) {
      const directory = await this.queryStore<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } })
      const binding = directory.bindings.find((item) => item.kind === harness && item.descriptor === chat)
      const held = directory.teammates.find((item) => item.id === binding?.teammateId)
      if (held !== undefined) {
        await this.execute(ctx, {
          op: "leave",
          input: { actor: { sessionId: held.sessionId, teammateId: held.id }, handoff: null, chat },
        })
      }
    }

    const explicitTitle = typeof rawTitle === "string" && rawTitle.trim() !== "" ? rawTitle : undefined
    const adapter = this.registry.adapter(harness)
    const title = explicitTitle ?? (event === ChatLifecycleEvent.Start ? await adapter?.storedTitle?.(ctx.settings, chat) : undefined)
    ctx.bus.emit(CliEvent.ChatTitled, {
      kind: harness,
      teammate: event === ChatLifecycleEvent.End || teammate === null ? "" : teammate.teammate,
      title,
    })
  }

  private async resumeChat(ctx: CommandContext, harness: ChatKind, chat: string): Promise<IdentityViewV1 | null> {
    const last = await this.queryStore<{ teammate: IdentityViewV1 | null; active: boolean }>(ctx, {
      op: "last-chat",
      input: { kind: harness, descriptor: chat },
    })
    if (last.active) return last.teammate
    if (last.teammate === null) return null

    const route = await this.registry.discoverRoute(harness, ctx.settings, chat)
    const bootId = await readFile("/proc/sys/kernel/random/boot_id", "utf8").then((id) => id.trim(), () => null)
    try {
      const executed = await this.execute(ctx, {
        op: "join",
        input: {
          actor: placeholderActor(),
          session: last.teammate.session,
          teammate: last.teammate.teammate,
          harness,
          chat,
          replace: false,
          route: route === null ? null : canonicalJson(route),
          bootId,
        },
      })
      return (executed.result as Extract<RetainedResultV1, { op: "join" }>).data.actor
    } catch {
      return null
    }
  }
}

function parseHookInput(input: string): ParsedHookInput {
  try {
    const value = JSON.parse(input) as Record<string, unknown> | null
    const id = value?.["session_id"] ?? value?.["sessionID"] ?? value?.["conversationId"]
    return {
      chat: typeof id === "string" ? id.trim() : "",
      file: value?.["file_path"],
      event: value?.["event"],
      hookEventName: value?.["hookEventName"],
      lastUserInput: value?.["lastUserInput"] ?? "",
      sessionTitle: value?.["session_title"],
    }
  } catch {
    return { chat: "" }
  }
}

function renderNotice(notice: Extract<NoticesData["bindings"][number], { state: "active" }>): string {
  const { actor, eligible, threads, remainingThreads } = notice
  let out = `ttt: ${eligible} unread for ${noticeLabel(actor)}. Run: ttt read\n`
  let shown = 0
  for (const thread of threads) {
    const line = `- thread ${thread.threadId}: ${thread.unread} unread, first ${thread.firstMessageId}\n`
    if (Buffer.byteLength(out + line) > NOTICE_BYTES - 100) break
    out += line
    shown += 1
  }
  const more = threads.length - shown + remainingThreads
  return more > 0 ? `${out}- ${more} more threads with unread mail remain\n` : out
}

function noticeLabel(actor: { session: string; teammate: string }): string {
  const label = `${actor.session}:${actor.teammate}`
  return label.length > LABEL_CHARS ? `${label.slice(0, LABEL_CHARS - 3)}...` : label
}

function formatWakeBatch(
  messages: MessageViewV1[],
  bodies: Map<string, Buffer>,
  sessionName: string,
  remaining: number,
): string {
  const blocks = messages.map((message) => {
    const id = message.ref ?? message.messageId
    const thread = message.threadRef ?? message.threadName ?? ""
    const tags = [
      message.priority === ("urgent" as MessagePriority) ? "URGENT" : "",
      message.replyExpected ? "reply needed" : "",
    ].filter(Boolean).join(" · ")
    const sender = message.sender.session === sessionName
      ? message.sender.teammate
      : `${message.sender.session}:${message.sender.teammate}`
    const header = [thread, `${sender} ${id}`, tags].filter(Boolean).join(" · ")
    const text = message.body.kind === "inline"
      ? message.body.text
      : (bodies.get(message.messageId)?.toString("utf8") ?? "(body unavailable)")
    return `${header}\n${text}`
  })
  const footer = remaining > 0 ? `\n(${remaining} more unread; run ttt read)` : ""
  return `${blocks.join("\n---\n")}${footer}`
}

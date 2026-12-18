import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"

import { cliCommand } from "@ttt/cli-kit"
import {
  CHAT_KINDS,
  CliError,
  CliEvent,
  RuntimeBindingKind,
  assertNewName,
  checkName,
  outsideMarker,
  pickSession,
  usageError,
} from "@ttt/core"
import type { BindingRef, ChatKind, RetainedResultV1 } from "@ttt/core"
import type { Command } from "commander"

import { directoryOf, placeholder } from "../cli-context.ts"
import type { CliContext, CliScopes } from "../cli-context.ts"
import { dispatch } from "./messages.ts"

const USAGE = `usage: ttt join [SESSION] [--name NAME] [--replace] [--harness ${CHAT_KINDS.join("|")}]`

interface JoinOptions {
  name?: string
  replace: boolean
  harness?: string
}

export function joinCommand(scopes: CliScopes): Command {
  return cliCommand("join", USAGE, "bind this chat to a teammate")
    .argument("[session]")
    .option("--name <name>")
    .option("--replace", "", false)
    .option("--harness <harness>")
    .action(async(given: string | undefined, options: JoinOptions) => {
      if (given?.includes(":") === true) throw usageError(USAGE)
      await scopes.base((ctx) => join(ctx, given, options))
    })
}

/**
 * `ttt join [SESSION] [--name NAME] [--replace]`: binds this chat to a teammate using `ModuleRegistry`
 * `callerResolvers` and `bindingProviders`, then emits the single domain-pure `cli.chat.joined` event
 * and flushes the bus so `@ttt/harnesses` and `@ttt/tmux` react independently.
 */
async function join(ctx: CliContext, given: string | undefined, values: JoinOptions): Promise<void> {
  const { settings, registry } = ctx
  const picked = pickChat(settings.chats, values.harness)
  const chat = picked ?? { harness: "shell" as const, chat: randomUUID() }
  const found = picked === undefined ? undefined : await directoryOf(ctx, null)
  const binding = found?.bindings.find((item) => item.kind === chat.harness && item.descriptor === chat.chat)
  const current = found?.teammates.find((item) => item.id === binding?.teammateId)
  const joined = found?.sessions.find((item) => item.id === current?.sessionId)

  // Without a name, a chat that already joined reports its binding instead of creating a second teammate.
  if (values.name === undefined && given === undefined && current !== undefined && joined !== undefined) {
    process.stdout.write(`already joined as ${joined.name}:${current.name}\n`)
    return
  }

  // Resolve optional caller hint via registered callerResolvers (zero @ttt/tmux imports).
  let callerSession: string | undefined
  let callerClaim = null
  for (const resolver of registry.callerResolvers()) {
    const resolved = await resolver(settings, ctx).catch(() => null)
    if (resolved !== null && resolved.claim !== null) {
      callerSession = resolved.session
      callerClaim = resolved.claim
      break
    }
  }

  const session = await pickSession(
    given,
    callerSession === undefined ? undefined : { session: callerSession, paneId: settings.currentPane ?? "" },
    joined?.name,
  )
  const teammate = values.name ?? defaultName(chat.harness, chat.chat)
  checkName(() => {
    assertNewName(session, "session name")
    assertNewName(teammate, "teammate name")
  })

  const inSession = callerSession !== undefined && callerSession.toLowerCase() === session.toLowerCase()
  const registration = inSession && callerClaim !== null ? { actor: callerClaim, targets: [] } : undefined

  // Discover non-secret wake route via the owning BindingProvider (zero routeOf switch).
  const provider = registry.bindingProvider(chat.harness)
  const route = (await provider?.discoverRoute?.(settings, chat.chat)) ?? null

  // Collect replaced bindings before join so `@ttt/harnesses` can clean up stale files on `cli.chat.joined`.
  const replacedBindings: BindingRef[] = values.replace
    ? await collectReplacedBindings(ctx, session, teammate, chat)
    : []

  let data: Extract<RetainedResultV1, { op: "join" }>["data"]
  try {
    const bootId = await readFile("/proc/sys/kernel/random/boot_id", "utf8").then((id) => id.trim(), () => null)
    const { outcome, complete } = await dispatch(
      ctx,
      "join",
      {
        actor: placeholder(),
        session,
        teammate,
        ...chat,
        replace: values.replace,
        route,
        bootId,
      },
      registration,
    )
    await complete()
    data = (outcome.result as Extract<RetainedResultV1, { op: "join" }>).data
  } catch(error) {
    if (error instanceof CliError && error.message === "IDENTITY_CONFLICT") {
      const held = await holderKind(ctx, session, teammate)
      throw new CliError(held === undefined
        ? `IDENTITY_CONFLICT: this chat joined another teammate, or ${session}:${teammate} is reserved; rerun with --replace to move this chat`
        : `${session}:${teammate} is held by ${/^[aeiou]/.test(held) ? "an" : "a"} ${held} chat; if closed: ttt join ${session} --name ${teammate} --replace`, 1)
    }
    throw error
  }

  await rm(outsideMarker(settings.home, chat.harness, chat.chat), { force: true })
  ctx.bus.emit(CliEvent.ChatJoined, {
    actor: data.actor,
    bindingId: data.bindingId,
    kind: chat.harness,
    chat: chat.chat,
    route,
    replace: values.replace,
    replacedBindings: data.changed ? replacedBindings : [],
    changed: data.changed,
  })
  await ctx.bus.flush()

  const line = `${data.changed ? "joined" : "already joined"} as ${data.actor.session}:${data.actor.teammate}`
  // A new shell chat prints `eval`-able output: the export, then the result as a shell comment.
  process.stdout.write(picked === undefined ? `export TTT_CHAT=${chat.chat}\n# ${line}\n` : `${line}\n`)
  if (data.handoff !== null) {
    process.stdout.write(`${picked === undefined ? "# " : ""}handoff: ${data.handoff}${existsSync(data.handoff) ? "" : " (missing)"}\n`)
  }
  if (chat.harness === RuntimeBindingKind.OpenCode && route === null) {
    process.stdout.write("no OpenCode service registration serves this chat; it gets no native wake\n")
  }
}

/** `harness-xxxxxx` from the chat ID's last six letters or digits; UUIDv7 heads repeat across chats. */
function defaultName(harness: ChatKind, chat: string): string {
  return `${harness}-${chat.replace(/[^A-Za-z0-9]/g, "").slice(-6).toLowerCase() || "chat"}`
}

/** `--harness` names the chat; without it the one chat ID present, or none for a new shell chat. */
function pickChat(chats: { harness: ChatKind; chat: string }[], harness: string | undefined): { harness: ChatKind; chat: string } | undefined {
  if (harness !== undefined) {
    if (!(CHAT_KINDS as readonly string[]).includes(harness)) throw usageError(`unknown harness ${harness}; ${USAGE}`)
    const found = chats.find((item) => item.harness === harness)
    if (found === undefined) throw new CliError(`no ${harness} chat ID in this environment; run ttt join inside that harness`, 2)
    return found
  }
  if (chats.length > 1) throw new CliError(`several chats are present (${chats.map((item) => item.harness).join(", ")}); pass --harness`, 2)
  return chats[0]
}

/** The chat kind holding `session:teammate`, for the one-line conflict hint; undefined when no chat holds it. */
async function holderKind(ctx: CliContext, session: string, teammate: string): Promise<string | undefined> {
  const found = await directoryOf(ctx, session).catch(() => undefined)
  const target = found?.teammates.find((item) => item.key === teammate.toLowerCase())?.id
  return found?.bindings.find((binding) => binding.teammateId === target && binding.kind !== RuntimeBindingKind.Tmux)?.kind
}

async function collectReplacedBindings(
  ctx: CliContext,
  session: string,
  teammate: string,
  chat: { harness: ChatKind; chat: string },
): Promise<BindingRef[]> {
  const found = await directoryOf(ctx, session).catch(() => undefined)
  const target = found?.teammates.find((item) => item.key === teammate.toLowerCase())?.id
  if (target === undefined || found === undefined) return []
  return found.bindings
    .filter((binding) => binding.teammateId === target && binding.kind !== RuntimeBindingKind.Tmux)
    .filter((binding) => !(binding.kind === chat.harness && binding.descriptor === chat.chat))
    .map((binding) => ({ kind: binding.kind, descriptor: binding.descriptor }))
}

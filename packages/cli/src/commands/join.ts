import { NATIVE_HARNESSES } from "@ttt/board"
import type { DirectoryDataV1, NativeHarness, RetainedResultV1 } from "@ttt/board"
import { Tmux } from "@ttt/tmux"

import { parseCommandArgs } from "../args.ts"
import { CliError, usageError } from "../cli-error.ts"
import { boundTeammate, closeContext, explicitContext, parseAddress, placeholder, query, seatContext } from "../context.ts"
import { resolveSettings } from "../settings.ts"
import { dispatch } from "./messages.ts"

const USAGE = `usage: ttt join SESSION:TEAMMATE [--harness ${NATIVE_HARNESSES.join("|")}]`

/**
 * `ttt join SESSION:TEAMMATE`: binds this harness chat to a teammate outside tmux (DEC-141). Works
 * without tmux; inside a registered pane the pane already identifies the caller, so nothing changes.
 */
export async function join(argv: string[], binPath: string): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const { values, positionals } = parseCommandArgs(argv, { harness: { type: "string" } } as const)
  const [target, ...extra] = positionals
  if (target === undefined || extra.length > 0) throw usageError(USAGE)
  const address = parseAddress(target)
  const settings = await resolveSettings()
  const chat = pickChat(settings.chats, values.harness)
  const tmux = new Tmux(settings.tmux)
  const ctx = explicitContext(settings, tmux, binPath, address)
  try {
    const seat = settings.tmux.enabled ? await tmux.identity.detect(settings.currentPane).catch(() => null) : null
    if (seat !== null) {
      const { claim } = await seatContext(settings, tmux, binPath, seat, seat.windowName)
      const held = boundTeammate(claim!, await query<DirectoryDataV1>(ctx, { op: "directory", input: { session: null } }))
      if (held !== undefined) {
        process.stdout.write(`this tmux pane already identifies ${seat.session}:${held.name}; nothing changed\n`)
        return
      }
    }
    const { outcome, complete } = await dispatch(ctx, "join", { actor: placeholder(), session: address.session, teammate: address.teammate, ...chat })
    await complete()
    const data = (outcome.result as Extract<RetainedResultV1, { op: "join" }>).data
    process.stdout.write(`${data.changed ? "joined" : "already joined"} as ${data.actor.session}:${data.actor.teammate} (${data.actor.teammateId}) from ${chat.harness} chat ${chat.chat}\n`)
  } finally {
    closeContext(ctx)
  }
}

/** `--harness` names the chat; without it exactly one harness chat ID must be present. */
function pickChat(chats: { harness: NativeHarness; chat: string }[], harness: string | undefined): { harness: NativeHarness; chat: string } {
  if (harness !== undefined) {
    if (!(NATIVE_HARNESSES as readonly string[]).includes(harness)) throw usageError(`unknown harness ${harness}; ${USAGE}`)
    const found = chats.find((item) => item.harness === harness)
    if (found === undefined) throw new CliError(`no ${harness} chat session ID in this environment; run ttt join inside that harness`, 2)
    return found
  }
  const [only, ...more] = chats
  if (only === undefined) throw new CliError("no harness chat session ID in this environment; run ttt join inside Claude Code, Codex or OpenCode", 2)
  if (more.length > 0) throw new CliError(`several harness chats are present (${chats.map((item) => item.harness).join(", ")}); pass --harness`, 2)
  return only
}

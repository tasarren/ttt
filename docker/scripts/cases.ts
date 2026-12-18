// The behaviour matrix: one function per case, each proving what only a real harness TUI shows.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tui } from "./auth.ts"
import { CHAT_VAR, HARNESS, seed, setupTarget } from "./harness.ts"
import type { Target } from "./harness.ts"
import { expect, mark } from "./pane.ts"
import type { Pane } from "./pane.ts"
import { HOOK_LOG, SESSION, WORK } from "./settings.ts"

export const CASE = {
  setupGlobal: "setup_global",
  setupProject: "setup_project",
  join: "join",
  noticePrompt: "notice_prompt",
  readReply: "read_reply",
  idleWake: "idle_wake",
  noticeMidturn: "notice_midturn",
  urgentSteer: "urgent_steer",
  tmuxCreate: "tmux_create",
  leave: "leave",
  setupRemove: "setup_remove",
} as const
export type Case = (typeof CASE)[keyof typeof CASE]

/** Cells the README native-wake table does not claim. */
export const UNSUPPORTED: Partial<Record<Target, readonly Case[]>> = {
  claude: [CASE.urgentSteer], // TTT does not request steering for Claude Code.
  codex: [CASE.noticeMidturn], // One prompt hook; mid-turn mail waits for the next turn.
  "opencode-standalone": [CASE.idleWake, CASE.urgentSteer], // No service.json registration: `ttt join` finds no wake route, so idle and urgent wakes cannot reach the chat.
}

const SETUP = { updated: "updated", unchanged: "unchanged" } as const
const MIDTURN_SLEEP_S = 20
const STEER_SLEEP_S = 45
/** Mails sent together during the mid-turn case: a count no earlier notice shows. */
const MIDTURN_MAILS = 3

const RULE = "From now on, whenever a line that starts with ttt: reaches you, run ttt read with your shell tool and do what the mail asks."
const REPLY_REQUEST = (word: string): string => `Reply to this message with the word ${word}. Run ttt thread <this message's ID from the header> reply -- ${word}.`
const NOTICE = (count: number, name: string): string => `${count} unread for ${SESSION}:${name}`

/** `ttt hook` calls logged by the shim after `since` (epoch ms): `MS ARGS rc=CODE OUTPUT`. */
function hookCalls(since: number): string[] {
  return existsSync(HOOK_LOG) ? readFileSync(HOOK_LOG, "utf8").split("\n").filter((line) => Number(line.split(" ")[0]) > since) : []
}

export const CASES: Readonly<Record<Case, (pane: Pane) => Promise<void>>> = {
  async setup_global(pane) {
    const target = setupTarget(pane.harness)
    expect("setup", (await pane.ttt(["setup", pane.harness])).stdout.startsWith(SETUP.updated))
    expect("entry", readFileSync(target.path, "utf8").includes(target.entry), target.path)
    expect("repeat", (await pane.ttt(["setup", pane.harness])).stdout.trim() === SETUP.unchanged)
  },

  async setup_project(pane) {
    const target = setupTarget(pane.harness, WORK)
    expect("setup", (await pane.ttt(["setup", pane.harness, "--project"], pane.sender, join(WORK, "sub"))).code === 0)
    expect("entry", existsSync(target.path) && readFileSync(target.path, "utf8").includes(target.entry), target.path)
  },

  async join(pane) {
    // A registered, GUI-stamped pane shell starts the TUI; the agent joins through its own shell tool.
    await pane.tmux("send-keys", "-t", pane.id, `ttt whoami; ttt read --gui; ${tui(pane.target)}`, "Enter")
    await pane.ready()
    const answer = await pane.ask(`Use your shell tool to run exactly this command once: ttt join ${SESSION} --name ${pane.name} && printenv ${CHAT_VAR[pane.harness]} > ${pane.chatFile()} && echo DONE > FILE -- then reply DONE. ${RULE}`)
    expect("answer", answer.startsWith("DONE"), answer)
    const list = await pane.teammates()
    expect("listed", list.some((item) => item.name === pane.name && item.harness === pane.harness), JSON.stringify(list))
    expect("chat id", existsSync(pane.chatFile()) && readFileSync(pane.chatFile(), "utf8").trim() !== "")
  },

  async notice_prompt(pane) {
    // OpenCode's context hook and agy PreInvocation show only urgent mail; Claude and Codex prompt hooks show any unread mail.
    const urgent = pane.harness === HARNESS.opencode || pane.harness === HARNESS.antigravity
    const body = mark()
    const count = await pane.unread() + 1
    const sentAt = Date.now()
    await pane.send(`${body}: no action needed, do not reply.`, urgent, true)
    const answer = await pane.ask("Use your shell tool to run exactly: echo DONE > FILE -- then reply DONE.")
    expect("answer", answer.startsWith("DONE"), answer)
    // The hook log holds what ttt handed the harness for this prompt; weak models quote their context unreliably.
    const calls = hookCalls(sentAt)
    expect("notice", calls.some((line) => line.includes(`ttt: ${NOTICE(count, pane.name)}`)), calls.join(" | ").slice(0, 300))
    expect("no body in hook", !calls.some((line) => line.includes(body)))
  },

  async read_reply(pane) {
    const word = mark()
    const id = await pane.send(REPLY_REQUEST(word))
    await pane.type(`Use your shell tool to run ttt read, then reply to message ${id} with: ttt thread ${id} reply -- ${word}`)
    await pane.waitFor("reply in thread", () => pane.replied(id, word))
  },

  async idle_wake(pane) {
    // Nothing is typed into the TUI.
    await pane.wake(true)
    const word = mark()
    const sentAt = Date.now()
    const id = await pane.send(REPLY_REQUEST(word))
    await pane.waitFor("woken reply in thread", () => pane.replied(id, word))
    if (pane.harness === HARNESS.claude) {
      // Claude's wake hook reads the mail itself and prints its full body into the transcript.
      const calls = hookCalls(sentAt).filter((line) => line.includes("claude --wake"))
      expect("wake body", calls.some((line) => line.includes(word)), calls.join(" | ").slice(0, 300))
    }
  },

  async notice_midturn(pane) {
    // Mid-turn hooks show only urgent mail: normal mail must stay quiet. Claude's mid-turn notice is its wake hook.
    const claudeWake = pane.harness === HARNESS.claude
    await pane.wake(claudeWake)
    const first = mark()
    const rest = [mark(), mark()].slice(0, MIDTURN_MAILS - 1)
    const marks = [first, ...rest]
    const sentAt = Date.now()
    await Promise.all([
      pane.ask(`Use your shell tool to run exactly: sleep ${MIDTURN_SLEEP_S} -- then run exactly: echo DONE > FILE`),
      pane.sendWhileSleeping(MIDTURN_SLEEP_S, `${first}: no action needed.`, false, !claudeWake).then(async() => {
        for (const item of rest) await pane.send(`${item}: no action needed.`, false, !claudeWake)
      }),
    ])
    const calls = hookCalls(sentAt)
    if (claudeWake) {
      const wake = calls.filter((line) => line.includes("claude --wake"))
      expect("wake body", marks.every((item) => wake.some((line) => line.includes(item))), wake.join(" | ").slice(0, 300))
    } else {
      expect("quiet midturn", !calls.some((line) => line.includes(`unread for ${SESSION}:${pane.name}`)), calls.join(" | ").slice(0, 300))
    }
  },

  async urgent_steer(pane) {
    await pane.wake(true)
    const urgent = mark()
    // Three stages, each failing under its own label: the tool never started, no answer after the steer,
    // or the answer lacks the urgent body. The answer clock starts once the sleep runs.
    // Ask for the urgent word, not a context dump: the model refuses prompts that look like context exfiltration.
    const file = await pane.prompt(`Use your shell tool to run exactly: sleep ${STEER_SLEEP_S} -- alone and wait for it to return. Only after it returned, in a new step, if a new message arrived while you slept, write the word after "urgent" from it into FILE with one shell command; otherwise write NONE into FILE. Do not run ttt yet.`)
    await pane.sendWhileSleeping(STEER_SLEEP_S, `urgent ${urgent}`, true)
    const answer = await pane.answer(file, "answer after steer")
    // The urgent body reached the turn that was running.
    expect("steered", answer.includes(urgent), answer)
  },

  async tmux_create(pane) {
    const window = `${pane.name}T`
    // --ready none: the lab answers startup dialogs itself, then waits for the ready line.
    const created = await pane.ttt(["tmux", "create", "--session", SESSION, "--window", window, "--harness", pane.harness, "--ready", "none", "--cwd", WORK])
    expect("create", created.code === 0 && created.stdout.includes(`created ${window}`), created.stderr)
    await pane.ready(`${SESSION}:${window}`)
    const list = await pane.teammates()
    expect("registered", list.some((item) => item.name === window && item.window === window), JSON.stringify(list))
    await pane.ttt(["tmux", "close", "--session", SESSION, window])
  },

  async leave(pane) {
    const answer = await pane.ask("Use your shell tool to run exactly: ttt leave > FILE 2>&1 -- then reply DONE.")
    expect("left", answer.includes(`left ${SESSION}:${pane.name}`), answer)
    // The chat is unbound; the name stays as an offline teammate and still takes mail (README: leave).
    const after = await pane.ttt(["whoami"], pane.chatEnv())
    expect("unbound", after.code === 2 && after.stderr.includes("ttt join"), after.stderr)
    expect("seat gone", !(await pane.teammates()).some((item) => item.name === pane.name))
    expect("name kept", (await pane.teammates(true)).some((item) => item.name === pane.name))
    await pane.send(`${mark()}: mail for an offline teammate.`)
  },

  async setup_remove(pane) {
    for (const root of [undefined, WORK]) {
      // An entry ttt does not own, beside the ttt entry in the same scope: removal keeps it.
      const target = setupTarget(pane.harness, root)
      const kept = `keep-${mark()}`
      const config = JSON.parse(readFileSync(target.path, "utf8")) as Record<string, unknown>
      seed(pane.harness, config, kept)
      writeFileSync(target.path, JSON.stringify(config, null, 2))
      expect("remove", (await pane.ttt(["setup", pane.harness, "--remove", ...(root ? ["--project"] : [])])).code === 0)
      const text = readFileSync(target.path, "utf8")
      expect("gone", !text.includes(target.entry), target.path)
      expect("kept", text.includes(kept), target.path)
    }
  },
}

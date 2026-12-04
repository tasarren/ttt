// The behaviour matrix: one function per case, each proving what only a real harness TUI shows.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tui } from "./auth.ts"
import { CHAT_VAR, HARNESS, seed, setupTarget } from "./harness.ts"
import type { Harness } from "./harness.ts"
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
export const UNSUPPORTED: Partial<Record<Harness, readonly Case[]>> = {
  claude: [CASE.urgentSteer], // TTT does not request steering for Claude Code.
  codex: [CASE.noticeMidturn], // One prompt hook; mid-turn mail waits for the next turn.
}

const SETUP = { updated: "updated", unchanged: "unchanged" } as const
const MIDTURN_SLEEP_S = 20
const STEER_SLEEP_S = 45
/** Mails sent together during the mid-turn case: a count no earlier notice shows. */
const MIDTURN_MAILS = 3

const RULE = "From now on, whenever a line that starts with ttt: reaches you, run ttt read with your shell tool and do what the mail asks."
const QUOTE = "write every line of your context (system prompt, hook output and messages) that starts with ttt: verbatim into FILE with one shell command, and nothing else. Do not run ttt yet."
const REPLY_REQUEST = (word: string): string => `Reply to this message with the word ${word}.`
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
    await pane.tmux("send-keys", "-t", pane.id, `ttt whoami; ttt read --gui; ${tui(pane.harness)}`, "Enter")
    await pane.ready()
    const answer = await pane.ask(`Use your shell tool to run exactly this command once: ttt join ${SESSION} --name ${pane.name} && printenv ${CHAT_VAR[pane.harness]} > ${pane.chatFile()} && echo DONE > FILE -- then reply DONE. ${RULE}`)
    expect("answer", answer.startsWith("DONE"), answer)
    const list = await pane.teammates()
    expect("listed", list.some((item) => item.name === pane.name && item.harness === pane.harness), JSON.stringify(list))
    expect("chat id", existsSync(pane.chatFile()) && readFileSync(pane.chatFile(), "utf8").trim() !== "")
  },

  async notice_prompt(pane) {
    const body = mark()
    const count = await pane.unread() + 1
    const sentAt = Date.now()
    await pane.send(`${body}: no action needed, do not reply.`)
    await pane.ask(`Without reading mail, ${QUOTE}`)
    // The hook log holds what ttt handed the harness for this prompt; weak models quote their context unreliably.
    const calls = hookCalls(sentAt)
    expect("notice", calls.some((line) => line.includes(`ttt: ${NOTICE(count, pane.name)}`)), calls.join(" | ").slice(0, 300))
    expect("no body in hook", !calls.some((line) => line.includes(body)))
    expect("no body on screen", !(await pane.capture()).includes(body))
  },

  async read_reply(pane) {
    const word = mark()
    const id = await pane.send(REPLY_REQUEST(word))
    await pane.type("Use your shell tool to run ttt read, then answer the newest message with ttt reply as it asks.")
    await pane.waitFor("reply in thread", () => pane.replied(id, word))
  },

  async idle_wake(pane) {
    // Nothing is typed into the TUI.
    await pane.wake(true)
    const word = mark()
    const id = await pane.send(REPLY_REQUEST(word))
    await pane.waitFor("woken reply in thread", () => pane.replied(id, word))
  },

  async notice_midturn(pane) {
    // Hooks only, except Claude: its mid-turn notice is the wake hook.
    await pane.wake(pane.harness === HARNESS.claude)
    const count = await pane.unread() + MIDTURN_MAILS
    let sentAt = 0
    await Promise.all([
      pane.ask(`Use your shell tool to run exactly: sleep ${MIDTURN_SLEEP_S} -- then run exactly: echo DONE > FILE`),
      pane.sendWhileSleeping(MIDTURN_SLEEP_S, `${mark()}: no action needed.`).then(async() => {
        sentAt = Date.now()
        for (let mail = 1; mail < MIDTURN_MAILS; mail += 1) await pane.send(`${mark()}: no action needed.`)
      }),
    ])
    // The hook log proves the running turn got the notice.
    const calls = hookCalls(sentAt)
    expect("notice", calls.some((line) => line.includes(NOTICE(count, pane.name))), calls.join(" | ").slice(0, 300))
  },

  async urgent_steer(pane) {
    await pane.wake(true)
    // Three stages, each failing under its own label: the tool never started, no answer after the steer,
    // or the answer lacks the urgent message. The answer clock starts once the sleep runs.
    const file = await pane.prompt(`Use your shell tool to run exactly: sleep ${STEER_SLEEP_S} -- alone and wait for it to return. Only after it returned, in a new step, ${QUOTE}`)
    const id = await pane.sendWhileSleeping(STEER_SLEEP_S, `urgent ${mark()}`, true)
    const answer = await pane.answer(file, "answer after steer")
    // The urgent notice names the message ID; it reached the turn that was running.
    expect("steered", answer.includes(id), answer)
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

// One harness under test: its TUI in a registered tmux pane, the lab sender beside it, and every action the cases
// take on them. Each command is logged raw to the current case log; each wait reports live progress.
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tttConfig } from "./configs.ts"
import { CHAT_VAR, HARNESS_OF, READY } from "./harness.ts"
import type { Harness, Target } from "./harness.ts"
import { append, progress } from "./log.ts"
import { DIR, SESSION, WORK } from "./settings.ts"

const COMMAND_MS = 300_000
const WAIT_MS = 180_000
const POLL_MS = 2_000
const TYPE_PAUSE_MS = 1_000
const RESTART_MS = 3_000
/** Each long wait reports it is still waiting this often. */
const HEARTBEAT_MS = 30_000
const SCROLLBACK = "-300"
const MESSAGE_ID = /T\d{8}-\d+\.\d+/

/** Startup dialogs and the keys that answer them: folder trust Yes; Codex hook review and Claude auto-mode offer, second choice. */
const DIALOGS: readonly { pattern: RegExp, keys: readonly string[] }[] = [
  { pattern: /do you trust|trust (this|the) (folder|files)/i, keys: ["Enter"] },
  { pattern: /Hooks need review|Make auto mode your default/, keys: ["Down", "Enter"] },
]
/** OpenCode rotates a quoted suggestion in its empty prompt; that alone is no activity. */
const ROTATING_HINT = /Ask anything… ".*"/

export interface Result { code: number, stdout: string, stderr: string }
export interface Teammate { name: string, harness: string | null, window: string | null }

/** A failed expectation. The summary shows only the lab-named step; the detail (model or tool output) goes to the raw log. */
export class Failure extends Error {
  readonly detail: string

  constructor(step: string, detail = "") {
    super(step)
    this.detail = detail
  }
}

export const mark = (): string => `M${randomBytes(4).toString("hex")}`
export const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms) })

export function expect(step: string, ok: boolean, detail = ""): void {
  if (!ok) throw new Failure(step, detail)
}

/** Runs a command to completion with stdin closed; logs it, its output and exit code to `log`. */
export function run(log: string, command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = WORK): Promise<Result> {
  return new Promise((done) => {
    execFile(command, args, { cwd, env: { ...process.env, ...env }, timeout: COMMAND_MS, maxBuffer: 64 << 20 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0
      append(log, `$ ${command} ${args.join(" ")}\n${stdout}${stderr}[exit ${code}]\n\n`)
      done({ code, stdout, stderr })
    }).stdin?.end()
  })
}

export class Pane {
  readonly target: Target
  readonly harness: Harness
  /** Teammate name and tmux window. */
  readonly name: string
  readonly id: string
  /** The lab sender's chat: every `ttt` the lab runs as itself. */
  readonly sender: NodeJS.ProcessEnv
  /** Raw log of the running case. */
  log: string
  /** Live progress scope: `harness case`. */
  scope: string

  constructor(target: Target, name: string, id: string, sender: NodeJS.ProcessEnv, log: string) {
    this.target = target
    this.harness = HARNESS_OF[target]
    this.name = name
    this.id = id
    this.sender = sender
    this.log = log
    this.scope = target
  }

  run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = WORK): Promise<Result> {
    return run(this.log, command, args, env, cwd)
  }

  ttt(args: readonly string[], env = this.sender, cwd = WORK): Promise<Result> {
    return this.run("ttt", args, env, cwd)
  }

  tmux(...args: string[]): Promise<Result> {
    return this.run("tmux", args)
  }

  say(message: string): void {
    progress(this.scope, message)
  }

  /** Polls `check` until it returns a value; reports the wait live and fails `step` after `ms`. */
  async waitFor<T>(step: string, check: () => Promise<T | undefined>, ms = WAIT_MS): Promise<T> {
    const start = Date.now()
    let beat = start
    this.say(`waiting: ${step}`)
    while (Date.now() - start < ms) {
      const value = await check()
      if (value !== undefined) return value
      if (Date.now() - beat >= HEARTBEAT_MS) {
        beat = Date.now()
        this.say(`still waiting: ${step} (${Math.round((beat - start) / 1_000)}s)`)
      }
      await sleep(POLL_MS)
    }
    throw new Failure(`${step}: timed out`)
  }

  capture(target = this.id, scrollback = SCROLLBACK): Promise<string> {
    return this.tmux("capture-pane", "-p", "-J", "-t", target, "-S", scrollback).then((result) => result.stdout)
  }

  /** Waits until `target` shows the harness ready line, answering startup dialogs. */
  async ready(target = this.id): Promise<void> {
    const log = this.log
    await this.waitFor("TUI ready", async() => {
      // Screen polls go to their own file; the case log keeps the commands that matter.
      this.log = log.replace(/\.log$/, ".screen")
      const text = await this.capture(target)
      this.log = log
      if (READY[this.harness].test(text)) return true
      const dialog = DIALOGS.find((item) => item.pattern.test(text))
      if (dialog) {
        this.say(`answering dialog: ${dialog.pattern.source}`)
        await this.tmux("send-keys", "-t", target, ...dialog.keys)
      }
      return undefined
    })
  }

  /** Waits until the pane stops changing for one poll (spinners redraw while a turn runs). */
  async settled(): Promise<void> {
    let last = ""
    await this.waitFor("turn ended", async() => {
      const now = (await this.tmux("capture-pane", "-p", "-t", this.id)).stdout.replace(ROTATING_HINT, "")
      const same = now === last
      last = now
      return same || undefined
    })
  }

  /** Types `text` into the TUI once its last turn ended and submits it. */
  async type(text: string): Promise<void> {
    await this.settled()
    this.say(`typing: ${text}`)
    await this.tmux("send-keys", "-t", this.id, "-l", text)
    await sleep(TYPE_PAUSE_MS)
    await this.tmux("send-keys", "-t", this.id, "Enter")
  }

  /** Types a prompt whose answer the model writes to FILE with its shell tool; returns it once the turn ends. */
  async ask(prompt: string): Promise<string> {
    return this.answer(await this.prompt(prompt))
  }

  /** Types a prompt that names FILE; returns that file's path without waiting for the turn. */
  async prompt(prompt: string): Promise<string> {
    const file = join(DIR.lab, `answer-${mark()}`)
    await this.type(prompt.replaceAll("FILE", file))
    return file
  }

  /** Waits for the model to write `file`, then for its turn to end; returns the answer. */
  async answer(file: string, step = "answer file"): Promise<string> {
    await this.waitFor(step, async() => existsSync(file) || undefined)
    await this.settled()
    const answer = readFileSync(file, "utf8").trim()
    append(this.log, `answer:\n${answer}\n\n`)
    this.say(`answer: ${answer.length} characters`)
    return answer
  }

  /** Sends `body` from the lab sender to this teammate; returns the short message ID. */
  async send(body: string, urgent = false, noReply = false): Promise<string> {
    const sent = await this.ttt(["send", this.name, ...(urgent ? ["--urgent"] : []), ...(noReply ? ["--no-reply"] : []), "--", body])
    const id = MESSAGE_ID.exec(sent.stdout)?.[0]
    expect("send", sent.code === 0 && id !== undefined, sent.stderr)
    this.say(`sent${urgent ? " urgent" : ""}${noReply ? " no-reply" : ""} ${id!}`)
    return id!
  }

  /** Sends once the model's shell tool runs `sleep SECONDS`, so the mail arrives mid-turn. */
  async sendWhileSleeping(seconds: number, body: string, urgent = false, noReply = false): Promise<string> {
    await this.waitFor(`model runs sleep ${seconds}`, async() => (await this.run("pgrep", ["-fx", `sleep ${seconds}`])).code === 0 || undefined, 120_000)
    return this.send(body, urgent, noReply)
  }

  /** The thread of message `id` holds this teammate's reply carrying `word`. */
  async replied(id: string, word: string): Promise<true | undefined> {
    const blocks = (await this.ttt(["thread", id, "--full"])).stdout.split("\n---\n")
    const header = new RegExp(` · ${this.name} T\\d{8}-\\d+\\.\\d+ · `)
    return blocks.some((block) => block.split("\n").some((line) => header.test(line)) && block.includes(word)) || undefined
  }

  /** The environment of this teammate's own chat (its chat ID, as the harness set it). */
  chatEnv(): NodeJS.ProcessEnv {
    return { [CHAT_VAR[this.harness]]: readFileSync(this.chatFile(), "utf8").trim() }
  }

  chatFile(): string {
    return join(DIR.lab, `${this.name}.chat`)
  }

  /** The unread count, as this teammate's chat sees it. */
  async unread(): Promise<number> {
    return Number((await this.ttt(["read", "--count"], this.chatEnv())).stdout.trim())
  }

  async teammates(offline = false): Promise<Teammate[]> {
    return JSON.parse((await this.ttt(["teammate", "list", "--session", SESSION, "--json", ...(offline ? ["--offline"] : [])])).stdout) as Teammate[]
  }

  /** Native wake on or off; the daemon reads settings at restart. */
  async wake(on: boolean): Promise<void> {
    this.say(`native wake ${on ? "on" : "off"}`)
    tttConfig(on, this.target)
    await this.ttt(["daemon", "restart"])
    await sleep(RESTART_MS)
  }
}

import { readFile, realpath, stat } from "node:fs/promises"

import { UserOption } from "./options.ts"
import { TmuxError, TmuxFailure } from "./runner.ts"
import type { TmuxRunner } from "./runner.ts"

export interface TmuxSession {
  id: string
  name: string
  attached: boolean
  /** Session group name when the session shares windows with others (`new-session -t`). */
  group: string | undefined
}

export interface ServerInfo {
  version: string
  socketPath: string
  /** Config files the server loaded, comma-separated as tmux reports them; empty when none. */
  configFiles: string
}

/** A failed identity observation. It is never an empty inventory or proof of vacancy. */
export class IdentityEvidenceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "IdentityEvidenceError"
  }
}

/** Linux server generation evidence: the socket endpoint plus the process that owns it. */
export interface ServerIdentity {
  /** Canonical socket path: the endpoint selector, not a lifetime proof. */
  socketPath: string
  /** Kernel boot ID that scopes `startTime`. */
  bootId: string
  /** tmux server PID, as tmux reports it. */
  pid: number
  /** Field 22 of /proc/<pid>/stat: integer clock ticks since boot, kept as exact text. */
  startTime: string
}

export interface SessionIdentity {
  id: string
  /** tmux epoch seconds, kept as exact text; not a unique identifier by itself. */
  created: string
  /** Display label. Never identity, continuity or vacancy evidence. */
  name: string
}

export interface PaneIdentity {
  id: string
  windowId: string
  windowName: string
  /** Every session that currently holds this pane's window; a linked window appears in each. */
  memberships: SessionIdentity[]
}

export interface IdentitySnapshot {
  server: ServerIdentity
  sessions: SessionIdentity[]
  panes: PaneIdentity[]
}

const SERVER_FORMAT = "#{socket_path}\t#{pid}"
const SESSION_IDENTITY_FORMAT = "#{session_id}\t#{session_created}\t#{session_name}"
const PANE_IDENTITY_FORMAT = "#{pane_id}\t#{window_id}\t#{window_name}"
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id"
const SESSION_ID = /^\$\d+$/
const WINDOW_ID = /^@\d+$/
const PANE_ID = /^%\d+$/
const INTEGER = /^\d+$/

export interface TmuxWindow {
  name: string
  id: string
}

/** One live pane: identity plus the process id the pane started from. */
export interface LivePane {
  session: string
  window: string
  windowId: string
  pane: string
  /** Positional index within the window; the lowest is the original pane. */
  index: number
  pid: number
  /** `@ttt_agent`: the name of the agent seated in this pane, when stamped. */
  agent: string | undefined
}

/** A pane as `tree` shows it: `LivePane` plus what a human or agent wants to see at a glance. */
export interface TreePane extends LivePane {
  active: boolean
  dead: boolean
  cwd: string
  /** `#{pane_current_command}`: the foreground process name, never its arguments. */
  command: string
  title: string
  /** `@ttt_harness`, when ttt started the pane. */
  harness: string | undefined
  /** `@ttt_command`: the command line ttt started the pane with; never `pane_start_command`. */
  startCommand: string | undefined
  /** `#{history_limit}` in effect for this pane. */
  historyLimit: number
  /** `@ttt_title` of a helper pane. */
  paneTitle: string | undefined
}

export interface TreeWindow extends TmuxWindow {
  index: number
  active: boolean
  panes: TreePane[]
}

export interface TreeSession extends TmuxSession {
  windows: TreeWindow[]
}

const PANE_FORMAT = `#{session_name}\t#{window_name}\t#{window_id}\t#{pane_id}\t#{pane_index}\t#{pane_pid}\t#{${UserOption.Agent}}`
const TREE_PANE_FORMAT = `${PANE_FORMAT}\t#{pane_active}\t#{pane_dead}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_title}\t#{${UserOption.Harness}}\t#{${UserOption.Command}}\t#{history_limit}\t#{${UserOption.Title}}`
const SESSION_FORMAT = "#{session_id}\t#{session_name}\t#{session_attached}\t#{session_group}"
const PANE_FIELDS = 7

/** Lists sessions, windows, and panes as typed rows; malformed lines are skipped, never thrown. */
export class Inventory {
  private readonly run: TmuxRunner

  constructor(run: TmuxRunner) {
    this.run = run
  }

  /** Every session on the server; an absent server simply has none. */
  async listSessions(): Promise<TmuxSession[]> {
    const stdout = await this.run(["list-sessions", "-F", SESSION_FORMAT]).catch((error: unknown) => {
      if (error instanceof TmuxError && error.code === TmuxFailure.NoServer) return ""
      throw error
    })
    const sessions: TmuxSession[] = []
    for (const line of stdout.split("\n")) {
      const [id, name, attached, group] = line.split("\t")
      if (!id || !name || attached === undefined) continue
      sessions.push({ id, name, attached: attached !== "0", group: group || undefined })
    }
    return sessions
  }

  /** Version, socket, and config files of the server we talk to; one `display-message`. */
  async serverInfo(): Promise<ServerInfo> {
    const line = (await this.run(["display-message", "-p", "#{version}\t#{socket_path}\t#{config_files}"])).trim()
    const [version, socketPath, configFiles] = line.split("\t")
    if (!version || !socketPath) throw new Error(`unexpected tmux server info: ${JSON.stringify(line)}`)
    return { version, socketPath, configFiles: configFiles ?? "" }
  }

  /**
   * Fail-closed identity evidence for this server: the socket endpoint, the server process
   * generation, every session and every pane membership. Reads `/proc` directly; a failed or
   * malformed observation throws `IdentityEvidenceError` instead of returning partial data.
   */
  async identitySnapshot(): Promise<IdentitySnapshot> {
    const before = await this.serverDescriptor()
    const sessions = await this.sessionRows()
    const panes = await this.paneRows(sessions)
    const after = await this.serverDescriptor()
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new IdentityEvidenceError("tmux server evidence changed during inventory collection")
    }
    const sessionsAfter = await this.sessionRows()
    if (JSON.stringify(sessions) !== JSON.stringify(sessionsAfter)) {
      throw new IdentityEvidenceError("tmux session evidence changed during inventory collection")
    }
    return { server: before, sessions, panes }
  }

  /**
   * Re-observes one pane and returns it only when both snapshots agree on the server generation
   * and on the pane's window and memberships. The server is part of the same verified observation.
   */
  async identifyPane(paneId: string): Promise<{ server: ServerIdentity; pane: PaneIdentity }> {
    const first = await this.identitySnapshot()
    const selected = first.panes.find((pane) => pane.id === paneId)
    if (selected === undefined) throw new IdentityEvidenceError(`pane ${paneId} is not in the verified inventory`)
    const second = await this.identitySnapshot()
    const repeated = second.panes.find((pane) => pane.id === paneId)
    if (repeated === undefined
      || JSON.stringify(first.server) !== JSON.stringify(second.server)
      || JSON.stringify(selected) !== JSON.stringify(repeated)) {
      throw new IdentityEvidenceError(`pane ${paneId} changed during verification`)
    }
    return { server: second.server, pane: repeated }
  }

  private async serverDescriptor(): Promise<ServerIdentity> {
    const line = (await this.run(["display-message", "-p", SERVER_FORMAT])).trim()
    const [reportedPath, rawPid] = line.split("\t")
    const pid = Number(rawPid)
    if (!reportedPath || !Number.isInteger(pid) || pid <= 0) {
      throw new IdentityEvidenceError(`unexpected tmux server evidence: ${JSON.stringify(line)}`)
    }
    const socketPath = await realpath(reportedPath).catch((error: unknown) => {
      throw new IdentityEvidenceError(`cannot resolve tmux socket path ${reportedPath}`, { cause: error })
    })
    const socket = await stat(socketPath).catch((error: unknown) => {
      throw new IdentityEvidenceError(`cannot stat tmux socket path ${socketPath}`, { cause: error })
    })
    if (!socket.isSocket()) throw new IdentityEvidenceError(`tmux socket path ${socketPath} is not a Unix socket`)
    return { socketPath, bootId: await bootId(), pid, startTime: await processStartTime(pid) }
  }

  private async sessionRows(): Promise<SessionIdentity[]> {
    const stdout = await this.run(["list-sessions", "-F", SESSION_IDENTITY_FORMAT])
    const sessions: SessionIdentity[] = []
    for (const line of stdout.split("\n")) {
      if (line === "") continue
      const [id, created, name] = line.split("\t")
      if (!id || !created || !name || !SESSION_ID.test(id) || !INTEGER.test(created)) {
        throw new IdentityEvidenceError(`unexpected tmux session evidence: ${JSON.stringify(line)}`)
      }
      sessions.push({ id, created, name })
    }
    return sessions
  }

  private async paneRows(sessions: SessionIdentity[]): Promise<PaneIdentity[]> {
    const panes = new Map<string, PaneIdentity>()
    for (const session of sessions) {
      const stdout = await this.run(["list-panes", "-s", "-t", session.id, "-F", PANE_IDENTITY_FORMAT])
      for (const line of stdout.split("\n")) {
        if (line === "") continue
        const [id, windowId, windowName] = line.split("\t")
        if (!id || !windowId || !windowName || !PANE_ID.test(id) || !WINDOW_ID.test(windowId)) {
          throw new IdentityEvidenceError(`unexpected tmux pane evidence: ${JSON.stringify(line)}`)
        }
        const existing = panes.get(id)
        if (existing === undefined) {
          panes.set(id, { id, windowId, windowName, memberships: [session] })
          continue
        }
        if (existing.windowId !== windowId || existing.windowName !== windowName) {
          throw new IdentityEvidenceError(`pane ${id} reports inconsistent windows`)
        }
        if (existing.memberships.some((membership) => membership.id === session.id)) {
          throw new IdentityEvidenceError(`pane ${id} repeats session ${session.id}`)
        }
        existing.memberships.push(session)
      }
    }
    return [...panes.values()]
  }

  /**
   * True only when the recorded server generation is provably gone: another boot, a missing
   * `/proc` record, a different PID owner, or a different start time. Unreadable evidence and a
   * still-running matching process are not absence, so they throw or return false.
   */
  async serverAbsent(server: ServerIdentity): Promise<boolean> {
    if (await bootId() !== server.bootId) return true
    const startTime = await processStartTimeIfGone(server.pid)
    return startTime === undefined || startTime !== server.startTime
  }

  async hasSession(name: string): Promise<boolean> {
    return (await this.listSessions()).some((session) => session.name === name)
  }

  async listWindows(session: string): Promise<TmuxWindow[]> {
    const stdout = await this.run(["list-windows", "-t", session, "-F", "#{window_name}\t#{window_id}"])
    return stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter((parts): parts is [string, string] => parts.length === 2 && parts[0] !== "" && parts[1] !== "")
      .map(([name, id]) => ({ name, id }))
  }

  /** Windows with the unread badge each currently shows (`@ttt_unread`, 0 when unset), in one round trip. */
  async listBadges(session: string): Promise<Array<TmuxWindow & { unread: number }>> {
    const stdout = await this.run(["list-windows", "-t", session, "-F", `#{window_name}\t#{window_id}\t#{${UserOption.Unread}}`])
    const rows: Array<TmuxWindow & { unread: number }> = []
    for (const line of stdout.split("\n")) {
      const [name, id, badge] = line.split("\t")
      if (!name || !id) continue
      const unread = Number(badge)
      rows.push({ name, id, unread: Number.isInteger(unread) ? unread : 0 })
    }
    return rows
  }

  /** Every live pane on this server, with the process id each pane started from. */
  async listAllPanes(): Promise<LivePane[]> {
    const stdout = await this.run(["list-panes", "-a", "-F", PANE_FORMAT])
    const panes: LivePane[] = []
    for (const line of stdout.split("\n")) {
      const pane = parseLivePane(line.split("\t"))
      if (pane) panes.push(pane)
    }
    return panes
  }

  /** Session > Window > Pane for one session, in tmux order. */
  async tree(session: string): Promise<TreeSession> {
    const found = (await this.listSessions()).find((candidate) => candidate.name === session)
    if (!found) throw new Error(`tmux session does not exist: ${session}`)
    const windowRows = await this.run(["list-windows", "-t", session, "-F", "#{window_name}\t#{window_id}\t#{window_index}\t#{window_active}"])
    const paneRows = await this.run(["list-panes", "-s", "-t", session, "-F", TREE_PANE_FORMAT])
    const panesByWindow = new Map<string, TreePane[]>()
    for (const line of paneRows.split("\n")) {
      const pane = parseTreePane(line.split("\t"))
      if (!pane) continue
      const list = panesByWindow.get(pane.windowId) ?? []
      list.push(pane)
      panesByWindow.set(pane.windowId, list)
    }
    const windows: TreeWindow[] = []
    for (const line of windowRows.split("\n")) {
      const [name, id, rawIndex, active] = line.split("\t")
      const index = Number(rawIndex)
      if (!name || !id || !Number.isInteger(index)) continue
      const panes = (panesByWindow.get(id) ?? []).sort((a, b) => a.index - b.index)
      windows.push({ name, id, index, active: active === "1", panes })
    }
    return { ...found, windows }
  }
}

/** Reads the host boot ID; a missing or malformed record is uncertainty. */
async function bootId(): Promise<string> {
  const value = (await readFile(BOOT_ID_PATH, "utf8").catch((error: unknown) => {
    throw new IdentityEvidenceError(`cannot read ${BOOT_ID_PATH}`, { cause: error })
  })).trim()
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new IdentityEvidenceError(`unexpected boot ID: ${JSON.stringify(value)}`)
  return value
}

/** Field 22 (starttime) of /proc/<pid>/stat; the comm field may contain spaces and parentheses. */
async function processStartTime(pid: number): Promise<string> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8").catch((error: unknown) => {
    throw new IdentityEvidenceError(`cannot read /proc/${pid}/stat`, { cause: error })
  })
  return parseStartTime(pid, text)
}

/** Undefined only when the process record is gone; other read failures stay uncertainty. */
async function processStartTimeIfGone(pid: number): Promise<string | undefined> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new IdentityEvidenceError(`cannot read /proc/${pid}/stat`, { cause: error })
  })
  return text === undefined ? undefined : parseStartTime(pid, text)
}

function parseStartTime(pid: number, text: string): string {
  const close = text.lastIndexOf(")")
  const space = text.indexOf(" ")
  if (close < 0 || space < 0 || Number(text.slice(0, space)) !== pid) {
    throw new IdentityEvidenceError(`malformed /proc/${pid}/stat`)
  }
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const startTime = fields[19]
  if (startTime === undefined || !INTEGER.test(startTime)) {
    throw new IdentityEvidenceError(`malformed /proc/${pid}/stat: no start time`)
  }
  return startTime
}

function parseLivePane(parts: string[]): LivePane | undefined {
  const [session, window, windowId, pane, rawIndex, rawPid, agent] = parts
  const pid = Number(rawPid)
  const index = Number(rawIndex)
  if (!session || !window || !windowId || !pane || !Number.isInteger(pid) || !Number.isInteger(index)) return undefined
  return { session, window, windowId, pane, index, pid, agent: agent || undefined }
}

function parseTreePane(parts: string[]): TreePane | undefined {
  const live = parseLivePane(parts)
  if (!live) return undefined
  const [active, dead, cwd, command, title, harness, startCommand, historyLimit, paneTitle] = parts.slice(PANE_FIELDS)
  return {
    ...live,
    active: active === "1",
    dead: dead === "1",
    cwd: cwd ?? "",
    command: command ?? "",
    title: title ?? "",
    harness: harness || undefined,
    startCommand: startCommand || undefined,
    historyLimit: Number.isInteger(Number(historyLimit)) ? Number(historyLimit) : 0,
    paneTitle: paneTitle || undefined,
  }
}

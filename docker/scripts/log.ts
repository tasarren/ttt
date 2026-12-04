// Every lab output goes through here. Raw command logs, screens and model answers stay in the in-memory lab
// folder; stdout and the lab-out volume get only structured lines built from lab-owned names, redacted whole.
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { secrets } from "./auth.ts"

const SECRETS = secrets()
const REDACTED = "[redacted]"
const SCOPE_WIDTH = 26
const LINE_WIDTH = 120

export const redact = (text: string): string => SECRETS.reduce((all, secret) => all.replaceAll(secret, REDACTED), text)

/** First line of `text`, cut to `width` only after the whole text is redacted: no cut leaves a secret's prefix. */
export const line = (text: string, width = LINE_WIDTH): string => redact(text).split("\n")[0]!.slice(0, width)

/** Appends redacted `text` to a log file. */
export function append(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, redact(text))
}

/** One live line on stdout: `HH:MM:SS scope message`, so `docker compose run` shows where the lab is. */
export function progress(scope: string, message: string): void {
  process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${scope.padEnd(SCOPE_WIDTH)} ${line(message)}\n`)
}

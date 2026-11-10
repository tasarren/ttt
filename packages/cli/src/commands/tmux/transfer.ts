import { readFile } from "node:fs/promises"

import { isErrno } from "@ttt/board"

import { CliError, usageError } from "../../cli-error.ts"

/** Local help for a transfer verb pair; true means the caller is done. */
export function helpRequested(command: string | undefined, rest: string[], usage: string): boolean {
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    if (rest.length > 0) throw usageError(usage)
    process.stdout.write(`${usage}\n`)
    return true
  }
  return false
}

/** Read a user-named import file; a missing file is an exit-2 refusal, not a daemon error. */
export async function readTransferFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch(error) {
    if (isErrno(error, "ENOENT")) throw new CliError(`no such file: ${path}`, 2)
    throw error
  }
}

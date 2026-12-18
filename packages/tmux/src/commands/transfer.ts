import { readFile } from "node:fs/promises"

import { CliError, isErrno } from "@ttt/core"


/** Read a user-named import file; a missing file is an exit-2 refusal, not a daemon error. */
export async function readTransferFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch(error) {
    if (isErrno(error, "ENOENT")) throw new CliError(`no such file: ${path}`, 2)
    throw error
  }
}

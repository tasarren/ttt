import { Command, CommanderError } from "commander"

import { usageError } from "./errors.ts"

/** Commander outcomes that finish a request instead of failing it: help or the version was printed. */
const PRINTED: ReadonlySet<string> = new Set(["commander.help", "commander.helpDisplayed", "commander.version"])

/**
 * A Commander command that never exits the process. `--help` prints USAGE verbatim on stdout; parse errors throw,
 * and `runCommand` turns them into exit-2 usage errors.
 */
export function cliCommand(name: string, usage: string, summary = ""): Command {
  return new Command(name)
    .description(summary)
    .exitOverride()
    .configureHelp({ formatHelp: () => `${usage}\n` })
    .configureOutput({
      writeOut: (text) => process.stdout.write(text),
      // A group called without a verb prints its help through the error stream; it is still help.
      writeErr: (text) => process.stdout.write(text),
      outputError: () => undefined,
    })
}

/** The argument list each root command was last run with; `commandBody` finds the `--` in it. */
const rootArguments = new WeakMap<Command, readonly string[]>()

/** Parses ARGV (no program name) and runs the matched action; help and version are success, parse errors exit 2. */
export async function runCommand(command: Command, argv: string[]): Promise<void> {
  rootArguments.set(command, argv)
  try {
    await command.parseAsync(argv, { from: "user" })
  } catch(error) {
    if (!(error instanceof CommanderError)) throw error
    if (PRINTED.has(error.code)) return
    throw usageError(error.message.replace(/^error: /, ""))
  }
}

/**
 * Splits COMMAND's operands into the words before and after the first `--` on the command line. Commander stops
 * option parsing at `--` but keeps the rest among the operands, so the arguments `runCommand` saw mark the boundary.
 */
export function commandBody(command: Command): { operands: string[]; body: string[] | undefined } {
  let root = command
  while (root.parent !== null) root = root.parent
  const argv = rootArguments.get(root) ?? []
  const terminator = argv.indexOf("--")
  if (terminator < 0) return { operands: command.args, body: undefined }
  const body = argv.slice(terminator + 1)
  return { operands: command.args.slice(0, command.args.length - body.length), body }
}

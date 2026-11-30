/** An error whose message is meant for the operator; exit code 2 means "bad usage or config". */
export class CliError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.name = "CliError"
    this.exitCode = exitCode
  }
}

export function usageError(message: string): CliError {
  return new CliError(`${message} (see: ttt --help)`, 2)
}

/** The text of any thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs a board name check: a refusal becomes a usage error, or a config error naming FILE (exit 2 both). */
export function checkName(check: () => void, file?: string): void {
  try { check() } catch(error) { throw file === undefined ? usageError(errorMessage(error)) : new CliError(`${file}: ${errorMessage(error)}`, 2) }
}

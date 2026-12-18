import { WaitOutcome } from "../index.ts"

import { boundedInt } from "@ttt/cli-kit"
import { CliError, errorMessage, usageError } from "@ttt/core"
import type { TmuxVerbContext } from "./tmux-context.ts"
import { resolvePaneTarget } from "./target.ts"


/**
 * `ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]`: blocks until a line on the pane's
 * screen matches the regular expression. Exit 0 with the line on a match; exit 1 on timeout,
 * so scripts can branch. Bounded by `wait.maxSeconds` like message waits.
 */
export async function wait(ctx: TmuxVerbContext, name: string, options: { for?: string; timeout?: string }): Promise<void> {
  const wanted = options.for
  if (wanted === undefined) throw usageError("usage: ttt tmux wait TARGET --for PATTERN [--timeout SECONDS]")
  let pattern: RegExp
  try {
    pattern = new RegExp(wanted)
  } catch(error) {
    throw usageError(`--for is not a valid regular expression: ${errorMessage(error)}`)
  }
  const seconds = boundedInt(options.timeout, "--timeout", ctx.settings.wait.seconds, ctx.settings.wait.maxSeconds)
  const target = await resolvePaneTarget(ctx, name)
  const controller = new AbortController()
  const stop = (): void => {
    controller.abort()
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    const result = await ctx.tmux.screen.waitFor({ target: target.paneId, pattern, timeoutMs: seconds * 1_000, signal: controller.signal })
    switch (result.outcome) {
      case WaitOutcome.Matched:
        process.stdout.write(`${result.line ?? ""}\n`)
        return
      case WaitOutcome.TimedOut:
        throw new CliError(`${name} did not show /${wanted}/ within ${seconds}s`)
      case WaitOutcome.Aborted:
        throw new CliError("wait interrupted")
    }
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
}

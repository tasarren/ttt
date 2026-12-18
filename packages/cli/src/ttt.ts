#!/usr/bin/env node
import { resolve } from "node:path"

import { CliError, errorMessage } from "@ttt/core"

import { TttApp } from "./main.ts"

try {
  await new TttApp(resolve(process.argv[1]!)).run(process.argv.slice(2))
} catch(error) {
  process.stderr.write(`ttt: ${errorMessage(error)}\n`)
  process.exitCode = error instanceof CliError ? error.exitCode : 1
}

import process from 'node:process'
import { CommandExitError, log, runCommand } from '@stacksjs/cli'
import { NpmScript } from '@stacksjs/enums'
import { projectPath } from '@stacksjs/path'

// tsc has said what is wrong by the time it exits non-zero. Throwing here made
// Bun print the framework's own source around the throw, about 4 KB of it from
// a built package, after every failed typecheck.
const result = await runCommand(NpmScript.TestTypes, { cwd: projectPath(), childReportsFailure: true })
if (result.isErr && !(result.error instanceof CommandExitError))
  await log.error(result.error)
process.exit(result.isErr ? 1 : 0)

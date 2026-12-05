import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { runCommand } from '@stacksjs/cli'
import { handleError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { cleanProject } from '@stacksjs/utils'
import { pantryExecutable } from './build/ios-toolchain'

const cwd = projectPath()
const usePantry = existsSync(join(cwd, 'pantry.lock'))
  || existsSync(join(cwd, 'deps.yaml'))
  || existsSync(join(cwd, 'deps.yml'))

log.info('Cleaning project...')
await cleanProject()

log.info('Installing dependencies...')
const command = usePantry ? [pantryExecutable(cwd), 'install', '--linker', 'hoisted'] : ['bun', 'install']
const result = await runCommand(command, { cwd })

if (result.isErr) {
  handleError(result.error)
  process.exit(ExitCode.FatalError)
}

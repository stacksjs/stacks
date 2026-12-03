import type { CLI, InstallOptions } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log, onUnknownSubcommand, runCommand } from '@stacksjs/cli'
import { path as p } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

function isPantryManaged(cwd: string): boolean {
  return existsSync(join(cwd, 'pantry.lock'))
    || existsSync(join(cwd, 'deps.yaml'))
    || existsSync(join(cwd, 'deps.yml'))
}

function resolvePantryBin(cwd: string): string {
  const home = process.env.HOME || homedir()
  const candidates = [
    process.env.PANTRY_BIN,
    join(cwd, 'pantry', '.bin', 'pantry'),
    join(home, '.local', 'bin', 'pantry'),
    process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, 'pantry', 'global', 'bin', 'pantry') : undefined,
    join(home, '.local', 'share', 'pantry', 'global', 'bin', 'pantry'),
  ]
  return candidates.find((candidate): candidate is string => candidate !== undefined && candidate !== '' && existsSync(candidate)) ?? 'pantry'
}

export function install(buddy: CLI): void {
  const descriptions = {
    install: 'Install your dependencies',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('install', descriptions.install)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-v, --verbose', descriptions.verbose, { default: false })
    .option('--frozen-lockfile', 'Install the exact versions in the lockfile without updating it')
    .option('--ignore-scripts', 'Skip lifecycle scripts during installation')
    .action(async (options: InstallOptions) => {
      log.debug('Running `buddy install` ...', options)

      const cwd = p.projectPath()
      const usePantry = isPantryManaged(cwd)
      const manager = usePantry ? resolvePantryBin(cwd) : 'bun'
      const command = [manager, 'install']
      if (options.frozenLockfile) command.push('--frozen-lockfile')
      if (options.ignoreScripts) command.push('--ignore-scripts')
      const result = await runCommand(command, {
        ...options,
        cwd,
      })

      // Surface install failures as a non-zero exit code so CI pipelines
      // (and shell `&&` chains like `buddy install && buddy build`) actually
      // halt when dependencies don't resolve. The previous version awaited
      // and discarded the result, leaving the parent process at exit 0
      // even when install crashed.
      if (resultFailed(result)) {
        await log.error(`${usePantry ? 'pantry' : 'bun'} install failed`)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'install')
}

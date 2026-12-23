import process from 'node:process'
import { parseOptions, print } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { resolveDependencyUpgradeTarget, runDependencyUpgrade } from './bun-pins'

interface DependencyUpgradeCliOptions {
  readonly dryRun?: boolean
  readonly cwd?: string
  readonly project?: string | boolean
}

const options = parseOptions() as DependencyUpgradeCliOptions
const root = resolveDependencyUpgradeTarget(options, projectPath())
const result = runDependencyUpgrade(root, { dryRun: Boolean(options.dryRun) })

if (result.exitCode !== 0) {
  if (result.message)
    process.stderr.write(`${result.message}\n`)
  process.exit(result.exitCode)
}

if (result.message)
  print(result.message)

process.exit(ExitCode.Success)

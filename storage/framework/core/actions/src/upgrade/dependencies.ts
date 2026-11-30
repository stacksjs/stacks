import process from 'node:process'
import { parseOptions, print } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { resolveDependencyUpgradePlan } from './bun-pins'

interface DependencyUpgradeCliOptions {
  readonly dryRun?: boolean
  readonly cwd?: string
}

const options = parseOptions() as DependencyUpgradeCliOptions
const root = options.cwd ? String(options.cwd) : projectPath()
const plan = resolveDependencyUpgradePlan(root)

if (options.dryRun) {
  print(`DRY RUN: Would run \`${plan.command.join(' ')}\` in ${root} (${plan.reason}). No changes were made.`)
  process.exit(ExitCode.Success)
}

const proc = Bun.spawnSync([...plan.command], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
})
process.exit(proc.exitCode === 0 ? ExitCode.Success : ExitCode.FatalError)

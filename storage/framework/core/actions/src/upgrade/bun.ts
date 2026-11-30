import process from 'node:process'
import { parseOptions, print } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { applyBunPinChanges, parseExactBunVersion, planBunPinChanges } from './bun-pins'

interface BunUpgradeCliOptions {
  readonly dryRun?: boolean
  readonly version?: string
  readonly cwd?: string
}

const options = parseOptions() as BunUpgradeCliOptions
const root = options.cwd ? String(options.cwd) : projectPath()
const requested = options.version ? String(options.version) : Bun.version
const targetVersion = parseExactBunVersion(requested)

if (!targetVersion) {
  console.error(`Invalid Bun version "${requested}". Pass an exact semver such as --version 1.4.5.`)
  process.exit(ExitCode.InvalidArgument)
}

if (options.dryRun) {
  const changes = planBunPinChanges(root, targetVersion)
  if (changes.length === 0) {
    print(`DRY RUN: Bun pins in ${root} are already at ${targetVersion} (or no pin files present). No changes were made.`)
  }
  else {
    print(`DRY RUN: Would update ${changes.length} Bun pin(s) to ${targetVersion}:`)
    for (const change of changes)
      print(`  ${change.file}: ${change.from} -> ${change.to}`)
  }
  process.exit(ExitCode.Success)
}

const applied = applyBunPinChanges(root, targetVersion)
if (applied.length > 0) {
  print(`Updated ${applied.length} Bun pin(s) to ${targetVersion}:`)
  for (const change of applied)
    print(`  ${change.file}: ${change.from} -> ${change.to}`)
  process.exit(ExitCode.Success)
}

// No project pins needed updating: explicitly attempt `bun upgrade` if not pinned
// via an explicit --version, propagating non-zero exit codes rather than faking success.
if (options.version) {
  print(`Bun pins are already at ${targetVersion}.`)
  process.exit(ExitCode.Success)
}

const proc = Bun.spawnSync(['bun', 'upgrade'], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit'],
})
process.exit(proc.exitCode === 0 ? ExitCode.Success : ExitCode.FatalError)

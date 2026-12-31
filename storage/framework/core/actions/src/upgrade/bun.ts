import process from 'node:process'
import { parseOptions, print } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import {
  applyBunPinChanges,
  parseExactBunVersion,
  planBunPinChanges,
  resolveLatestStableBunVersion,
} from './bun-pins'

interface BunUpgradeCliOptions {
  readonly dryRun?: boolean
  readonly version?: string
  readonly cwd?: string
}

const options = parseOptions() as BunUpgradeCliOptions
const root = options.cwd ? String(options.cwd) : projectPath()

let targetVersion: string | null = null

if (options.version) {
  targetVersion = parseExactBunVersion(String(options.version))

  if (!targetVersion) {
    console.error(`Invalid Bun version "${options.version}". Pass an exact semver such as --version 1.4.5.`)
    process.exit(ExitCode.InvalidArgument)
  }
}
else {
  try {
    targetVersion = await resolveLatestStableBunVersion()
  }
  catch {
    targetVersion = parseExactBunVersion(Bun.version)
  }

  if (!targetVersion) {
    console.error('Could not resolve a stable Bun version. Pass --version <semver> explicitly.')
    process.exit(ExitCode.FatalError)
  }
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

let applied

try {
  applied = applyBunPinChanges(root, targetVersion, { verifyLockfile: true })
}
catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(ExitCode.FatalError)
}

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

import type { CLI, UpgradeOptions } from '@stacksjs/types'
import process from 'node:process'
import { runUpgrade } from '@stacksjs/actions/upgrade/run'
import { intro, log, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function upgrade(buddy: CLI): void {
  const descriptions = {
    upgrade: 'Upgrade the Stacks framework to the latest version',
    version: 'Install a specific version (e.g., 0.70.23)',
    canary: 'Upgrade to the latest canary (bleeding-edge `main`) build',
    stable: 'Switch to the latest vetted stable release',
    dryRun: 'Preview the selected upgrades without writing, installing, or compiling',
    allowDowngrade: 'Accept a release that moves a dependency this app declares to an older version (refused by default)',
    force: 'Force re-download, bypassing cache and version checks',
    from: 'Sync from a local stacks checkout (e.g. ~/Code/stacks). Skips GitHub.',
    noPostinstall: 'Skip dependency installation and post-sync hooks (auto-imports, database types, migrations, AI setup)',
    verbose: 'Enable verbose output',
    dependencies: 'Upgrade your dependencies (deps.yaml & package.json)',
    bun: 'Upgrade Bun to the latest version',
    shell: 'Upgrade the shell integration (currently only supports Oh My Zsh)',
    binary: 'Upgrade the `stacks` binary to the latest version',
    project: 'Target a specific project',
    all: 'Upgrade framework, dependencies, Bun, shell integration, and binary',
  }

  // Main command: `buddy upgrade` upgrades the framework by default
  buddy
    .command('upgrade', descriptions.upgrade)
    .option('-V, --version <version>', descriptions.version)
    .option('--canary', descriptions.canary, { default: false })
    .option('--stable', descriptions.stable, { default: false })
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--allow-downgrade', descriptions.allowDowngrade, { default: false })
    .option('-f, --force', descriptions.force, { default: false })
    .option('--from <path>', descriptions.from)
    // No `default` here — cac treats `--no-postinstall` as a negation flag and
    // would set `postinstall: false` by default if we passed `default: false`,
    // making the script silently skip post-sync hooks even when the user did
    // not pass the flag. Letting cac handle the default keeps the natural
    // behavior: hooks run unless `--no-postinstall` is explicitly given.
    .option('--no-postinstall', descriptions.noPostinstall)
    .option('--verbose', descriptions.verbose, { default: false })
    .alias('update')
    .example('buddy upgrade')
    .example('buddy update')
    .example('buddy upgrade --from ~/Code/stacks')
    .example('buddy upgrade --version 0.70.23')
    .example('buddy upgrade --dry-run')
    .example('buddy upgrade --allow-downgrade')
    .example('buddy upgrade --canary')
    .example('buddy upgrade --stable')
    .example('buddy upgrade --force')
    .action(async (options: UpgradeOptions) => {
      log.debug('Running `buddy upgrade` ...', options)

      // cac parses `--no-postinstall` as `{ postinstall: false }`. The
      // shared `buddyOptions` serializer used by `runAction` drops keys
      // whose value is `false`, so the flag would silently disappear on
      // the way to the action. Re-emit it as a true boolean the action
      // already understands.
      const opts: UpgradeOptions = { ...options }

      if (opts.postinstall === false) {
        delete (opts as Record<string, unknown>).postinstall
        opts.noPostinstall = true
      }

      const perf = await intro('buddy upgrade')
      const result = await runUpgrade({ ...opts, framework: true })

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'Upgrade complete.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  // Upgrade everything in the shared dispatcher's documented order.
  buddy
    .command('upgrade:all', descriptions.all)
    .option('--from <path>', descriptions.from)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--canary', descriptions.canary, { default: false })
    .option('-f, --force', descriptions.force, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy upgrade:all')
    .action(async (options: UpgradeOptions) => {
      log.debug('Running `buddy upgrade:all` ...', options)

      const perf = await intro('buddy upgrade:all')

      // set all flag so the dispatcher runs everything
      options.all = true
      const result = await runUpgrade(options)

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade:all, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'All upgrades complete.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('upgrade:dependencies', descriptions.dependencies)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .alias('upgrade:deps')
    .example('buddy upgrade:dependencies')
    .action(async (options: UpgradeOptions) => {
      log.debug('Running `buddy upgrade:dependencies` ...', options)

      const perf = await intro('buddy upgrade:dependencies')
      options.dependencies = true
      const result = await runUpgrade(options)

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade:dependencies, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'Dependencies upgraded.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('upgrade:bun', descriptions.bun)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy upgrade:bun')
    .action(async (options: UpgradeOptions) => {
      log.debug('Running `buddy upgrade:bun` ...', options)

      const perf = await intro('buddy upgrade:bun')
      const result = await runUpgrade({ ...options, bun: true })

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade:bun, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'Bun upgraded.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('upgrade:shell', descriptions.shell)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy upgrade:shell')
    .action(async (options: UpgradeOptions) => {
      log.debug('Running `buddy upgrade:shell` ...', options)

      const perf = await intro('buddy upgrade:shell')
      const result = await runUpgrade({ ...options, shell: true })

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade:shell, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'Shell integration upgraded.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('upgrade:binary', descriptions.binary)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy upgrade:binary')
    .action(async (options: UpgradeOptions) => {
      if (!options.dryRun && process.getuid && process.getuid() !== 0) {
        log.warn('To upgrade the binary, you need to run this command with sudo, or as root.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.debug('Running `buddy upgrade:binary` ...', options)

      const perf = await intro('buddy upgrade:binary')
      const result = await runUpgrade({ ...options, binary: true })

      if (resultFailed(result)) {
        await outro(
          'While running buddy upgrade:binary, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(options.dryRun ? 'Upgrade preview complete.' : 'Binary upgraded.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, "upgrade")
}

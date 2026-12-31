import type { CLI, SeedOptions } from '@stacksjs/types'
import process from 'node:process'
import { intro, log, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { ExitCode } from '@stacksjs/types'
import { loadSeeders } from '../seeding'

export function seed(buddy: CLI): void {
  const descriptions = {
    seed: 'Seed your database',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('seed', descriptions.seed)
    .alias('db:seed')
    .option('--only [models]', 'Comma-separated list of models to seed', { default: '' })
    .option('--except [models]', 'Comma-separated list of models to skip', { default: '' })
    .option('--only-seeders [seeders]', 'Comma-separated list of application seeder classes to run', { default: '' })
    .option('--class [seeders]', 'Alias for --only-seeders: comma-separated list of application seeder classes to run', { default: '' })
    // Selecting a SET of seeders without naming each one. A deploy wants "the
    // cheap, idempotent ones", which is a property of the seeder and belongs
    // beside it — a name list in a deploy config goes stale the moment
    // somebody adds a seeder and does not think to update the list.
    .option('--tag [tags]', 'Comma-separated list of seeder tags to run (e.g. deploy)', { default: '' })
    .option('--except-seeders [seeders]', 'Comma-separated list of application seeder classes to skip', { default: '' })
    .option('--skip-models', 'Skip model-factory seeding', { default: false })
    .option('--skip-application-seeders', 'Skip application seeders', { default: false })
    .option('--include-defaults', 'Also seed the framework\'s built-in models', { default: false })
    // Escape hatch for the protected-model guard (stacksjs/stacks#1852).
    // By default `./buddy seed` skips auth/oauth models on a non-fresh
    // database so re-rolling the Personal Access Client secret doesn't
    // silently invalidate every currently-logged-in user's session.
    // Pass --allow-protected to override.
    .option('--allow-protected', 'Seed auth/oauth models even on a non-fresh DB (will invalidate live tokens)', { default: false })
    // Account foreign keys (User, Team, Customer) point only at accounts the
    // same run seeded, so invented rows never land on a real sign-in. A
    // scratch database whose accounts are fixtures from an earlier run opts
    // in to using them (stacksjs/stacks#2861).
    .option('--attach-accounts', 'Point seeded rows at existing User/Team/Customer rows, not only ones this run seeded (scratch databases only)', { default: false })
    .option('--fresh', 'Truncate tables before seeding', { default: false })
    .option('--append', 'Add rows to tables that already have some, instead of skipping them', { default: false })
    .option('--json', 'Output seeding summary as JSON', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: SeedOptions & { only?: string, except?: string, onlySeeders?: string, class?: string, exceptSeeders?: string, tag?: string, skipModels?: boolean, skipApplicationSeeders?: boolean, includeDefaults?: boolean, allowProtected?: boolean, attachAccounts?: boolean, fresh?: boolean, append?: boolean, json?: boolean, verbose?: boolean }) => {
      log.debug('Running `buddy seed` ...', options)

      const perf = options.json ? undefined : await intro('buddy seed')

      // Seeding walks every model carrying a `useSeeder` trait and fills its
      // table from the per-attribute `factory: faker => …` declarations. The
      // trait is where a model's seed count and fixtures live, so the model
      // stays the single place its data shape is described.
      const { runApplicationSeeders, seed: seedDatabase } = await loadSeeders()

      const list = (value?: string): string[] | undefined =>
        value ? value.split(',').map(entry => entry.trim()).filter(Boolean) : undefined

      const summary = options.skipModels
        ? { total: 0, successful: 0, failed: 0, results: [], duration: 0 }
        : await seedDatabase({
            verbose: options.verbose,
            fresh: options.fresh,
            append: options.append,
            only: list(options.only),
            except: list(options.except),
            includeDefaults: options.includeDefaults,
            allowProtected: options.allowProtected,
            attachAccounts: options.attachAccounts,
          })
      const onlySeedersList = list([options.onlySeeders, options.class].filter(Boolean).join(','))
      const applicationSummary = options.skipApplicationSeeders
        ? { total: 0, successful: 0, failed: 0, results: [], duration: 0 }
        : await runApplicationSeeders({
            verbose: options.verbose,
            only: onlySeedersList,
            except: list(options.exceptSeeders),
            tags: list(options.tag),
          })

      const APP_ENV = process.env.APP_ENV || 'local'
      const failures = summary.failed + applicationSummary.failed

      if (options.json) {
        process.stdout.write(`${JSON.stringify({ environment: APP_ENV, models: summary, seeders: applicationSummary, failures }, null, 2)}\n`)
        process.exit(failures > 0 ? ExitCode.FatalError : ExitCode.Success)
      }

      if (summary.total === 0 && applicationSummary.total === 0) {
        await outro(
          `No matching model or application seeders were found.`,
          { startTime: perf, useSeconds: true },
        )
        process.exit(ExitCode.Success)
      }

      await outro(
        `Seeded your ${APP_ENV} database. ${summary.successful}/${summary.total} model(s) and ${applicationSummary.successful}/${applicationSummary.total} application seeder(s) completed${failures > 0 ? `, ${failures} failed` : ''}.`,
        // A run that seeded 55 of 57 models exited non-zero and still closed
        // with a green SUCCESS line naming the two that failed, which is the
        // line an operator scanning for red actually reads.
        { startTime: perf, useSeconds: true, type: failures > 0 ? 'error' : 'success' },
      )
      process.exit(failures > 0 ? ExitCode.FatalError : ExitCode.Success)
    })

  // `./buddy seed:roles` — idempotently seed the default RBAC role packs
  // (admin, dev, client) introduced in stacksjs/stacks#1843. Re-runs are
  // safe — existing rows are skipped, not duplicated.
  buddy
    .command('seed:roles', 'Seed default RBAC role packs (admin, dev, client)')
    .alias('roles:seed')
    .action(async () => {
      const perf = await intro('buddy seed:roles')

      try {
        const { seedDefaultRoles } = await import('@stacksjs/auth')
        const result = await seedDefaultRoles()

        if (result.created.length === 0 && result.skipped.length > 0) {
          await outro(
            `All ${result.skipped.length} default role packs already exist - nothing to do.`,
            { startTime: perf, useSeconds: true },
          )
        }
        else {
          const createdNames = result.created.map(r => r.name).join(', ')
          await outro(
            `Created ${result.created.length} role pack(s): ${createdNames}. Skipped ${result.skipped.length} existing.`,
            { startTime: perf, useSeconds: true },
          )
        }

        process.exit(ExitCode.Success)
      }
      catch (err) {
        await outro(
          'Failed to seed default roles. Most often: migrations haven\'t run yet (try `./buddy migrate` first).',
          { startTime: perf, useSeconds: true },
          err as Error,
        )
        process.exit(ExitCode.FatalError)
      }
    })

  // `./buddy seed:admins` — make every address in config.auth.admins an
  // administrator (auth/src/admins.ts). Safe on every deploy: missing
  // accounts are created verified with an unknown password, existing ones
  // only gain the role, and nothing is ever revoked.
  buddy
    .command('seed:admins', 'Make every address in config.auth.admins an administrator')
    .alias('admins:seed')
    .action(async () => {
      const perf = await intro('buddy seed:admins')

      try {
        const { provisionAdmins } = await import('@stacksjs/auth')
        const result = await provisionAdmins()
        for (const admin of result)
          log.info(`${admin.outcome.padEnd(9)} ${admin.email} (user #${admin.userId})`)
        await outro(
          result.length === 0
            ? 'config.auth.admins is empty - nothing to do.'
            : `${result.filter(admin => admin.outcome !== 'unchanged').length} of ${result.length} administrator(s) changed.`,
          { startTime: perf, useSeconds: true },
        )
        process.exit(ExitCode.Success)
      }
      catch (err) {
        await outro('Failed to provision administrators.', { startTime: perf, useSeconds: true }, err as Error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, "seed")
}

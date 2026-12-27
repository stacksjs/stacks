/**
 * The deploy takes a dump before it migrates production (stacksjs/stacks#2313).
 *
 * `buddy deploy` runs `migrate` on every release, against the only copy of the
 * app's data, with nothing to go back to. The dump is spliced into the OWNER
 * site's preStart immediately ahead of the migrate step - the same site
 * `applyPersistentStatePaths` picks, because that is the one whose database is
 * about to change.
 *
 * Every mistake available here is a silent one. Backing up the wrong site backs
 * up nothing (the other sites do not own a database). Landing AFTER migrate
 * captures the damage instead of preventing it. Writing inside the release tree
 * means the release pruner deletes the backup along with the release. None of
 * those fail loudly, which is why each has a test.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateBackupKey } from '../src/backup-encryption'
import { applyPreMigrationBackup, applySharedBackupDir, buddyInvocationFrom, deployBackupProblems, preMigrationBackupCommand, projectDatabaseTarget } from '../src/commands/deploy'

const BACKUPS = projectDatabaseTarget('acme', 'backups')

/** One codebase, two server apps, one of them the database owner. */
function sites(): Record<string, any> {
  return {
    main: {
      start: 'bun storage/framework/runtime/production/serve.js',
      preStart: [
        'bun install',
        'bun build --production ...',
        'bun --conditions development storage/framework/core/buddy/src/cli.ts migrate',
      ],
    },
    api: {
      start: 'bun storage/framework/runtime/production/api.js',
      preStart: ['bun install', 'bun build --production ...'],
    },
    docs: { root: 'dist/docs' },
  }
}

function preStartOf(result: Record<string, any>, site: string): string[] {
  return result[site].preStart
}

describe('the pre-migration dump lands where it can do its job', () => {
  it('runs before migrate, not after it', () => {
    // After the migration, a dump captures the damage rather than what was
    // there before it.
    const out = applyPreMigrationBackup(sites(), BACKUPS)
    const preStart = preStartOf(out, 'main')

    const backupAt = preStart.findIndex(c => c.includes('db:backup'))
    const migrateAt = preStart.findIndex(c => /\bmigrate\b/.test(c))

    expect(backupAt).toBeGreaterThan(-1)
    expect(backupAt).toBeLessThan(migrateAt)
  })

  it('goes to the site that owns the database and no other', () => {
    const out = applyPreMigrationBackup(sites(), BACKUPS)

    expect(preStartOf(out, 'api').some(c => c.includes('db:backup'))).toBe(false)
    expect(out.docs).toEqual(sites().docs)
  })

  it('writes outside every release tree, so the release pruner cannot take it', () => {
    // A dump under `releases/<sha>/` is deleted with the release that wrote it,
    // which is exactly when the previous database would have been wanted.
    const out = applyPreMigrationBackup(sites(), BACKUPS)
    const backup = preStartOf(out, 'main').find(c => c.includes('db:backup'))!

    expect(backup).toContain('/var/www/acme-shared/backups')
    expect(backup).not.toContain('releases/')
  })

  it('tells the command it is running inside a deploy', () => {
    // `--before-migrations` is what lets a first-ever deploy, with no database
    // yet, succeed instead of failing the release over a missing file.
    const out = applyPreMigrationBackup(sites(), BACKUPS)

    expect(preStartOf(out, 'main').find(c => c.includes('db:backup'))).toContain('--before-migrations')
  })

  it('invokes buddy the same way the migrate step does', () => {
    // A release tree has no built binary, so in the monorepo the migrate step
    // runs buddy from source — and the dump has to go the same way.
    const monorepo = 'bun --conditions development storage/framework/core/buddy/src/cli.ts migrate'

    expect(preMigrationBackupCommand('/tmp/b', monorepo))
      .toBe('bun --conditions development storage/framework/core/buddy/src/cli.ts db:backup --before-migrations --out /tmp/b')
  })

  /**
   * The invocation used to be hard-coded to the monorepo's source path. An app
   * that installs Stacks from npm has no `storage/framework/…` directory, so
   * every one of those deploys died in preStart with "Module not found" —
   * before migrate, so the release was never promoted, and the failure had
   * nothing to do with anything the app had changed.
   */
  it('uses the installed CLI when that is what the app runs', () => {
    const installed = {
      api: {
        start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js',
        preStart: [
          'bun install --frozen-lockfile',
          'bun node_modules/@stacksjs/buddy/dist/cli.js migrate --no-auth --force',
        ],
      },
    }

    const backup = applyPreMigrationBackup(installed, BACKUPS).api.preStart[1]

    expect(backup).toBe(`bun node_modules/@stacksjs/buddy/dist/cli.js db:backup --before-migrations --out ${BACKUPS}`)
    expect(backup).not.toContain('storage/framework')
  })

  it('reads the invocation off the migrate step, whatever shape it takes', () => {
    expect(buddyInvocationFrom('./buddy migrate')).toBe('./buddy')
    expect(buddyInvocationFrom('buddy migrate --force')).toBe('buddy')
    expect(buddyInvocationFrom('bunx buddy db:migrate')).toBe('bunx buddy')
    expect(buddyInvocationFrom('bun node_modules/@stacksjs/buddy/dist/cli.js migrate:fresh')).toBe('bun node_modules/@stacksjs/buddy/dist/cli.js')
  })
})

describe('leaving alone what it should leave alone', () => {
  it('adds nothing to a project that never migrates', () => {
    const noMigrate = {
      main: { start: 'bun serve.js', preStart: ['bun install'] },
    }

    expect(applyPreMigrationBackup(noMigrate, BACKUPS)).toEqual(noMigrate)
  })

  it('is idempotent, so re-running the deploy pipeline cannot stack dumps up', () => {
    const once = applyPreMigrationBackup(sites(), BACKUPS)
    const twice = applyPreMigrationBackup(once, BACKUPS)

    expect(preStartOf(twice, 'main').filter(c => c.includes('db:backup'))).toHaveLength(1)
    expect(twice).toEqual(once)
  })

  it('respects an app that placed the dump itself', () => {
    // An app that already runs `db:backup` has chosen its own ordering, and
    // adding a second one would dump twice on every release.
    const custom = {
      main: {
        start: 'bun serve.js',
        preStart: ['./buddy db:backup --out /mnt/backups', './buddy migrate'],
      },
    }

    expect(applyPreMigrationBackup(custom, BACKUPS)).toEqual(custom)
  })

  it('leaves a site alone when its migrate step is not a buddy call', () => {
    // `bun run migrate` is a package script, `docker exec … migrate` is another
    // machine's shell. Splicing `<that prefix> db:backup` in front of either
    // one produces a command that does not exist, and a preStart that exits
    // non-zero takes the release down — the failure this whole path is meant
    // to prevent. No dump beats no deploy.
    const scripted = {
      main: { start: 'bun serve.js', preStart: ['bun install', 'bun run migrate'] },
    }

    expect(applyPreMigrationBackup(scripted, BACKUPS)).toEqual(scripted)
    expect(buddyInvocationFrom('bun run migrate')).toBeUndefined()
    expect(buddyInvocationFrom('docker compose exec api migrate')).toBeUndefined()
    expect(buddyInvocationFrom('migrate')).toBeUndefined()
  })

  it('does not mutate the sites it was handed', () => {
    const input = sites()
    applyPreMigrationBackup(input, BACKUPS)

    expect(input.main.preStart).toHaveLength(3)
  })

  it('dumps once when a site migrates more than once', () => {
    // Before the FIRST migrate: the point is the schema the release inherited.
    const twice = {
      main: {
        start: 'bun serve.js',
        preStart: ['bun install', './buddy migrate', 'echo mid', './buddy migrate'],
      },
    }

    const preStart = applyPreMigrationBackup(twice, BACKUPS).main.preStart
    expect(preStart.filter((c: string) => c.includes('db:backup'))).toHaveLength(1)
    expect(preStart.findIndex((c: string) => c.includes('db:backup'))).toBe(1)
  })
})

/**
 * A progress marker is not a migration.
 *
 * Apps put echo markers between preStart steps because the remote log runs
 * every command together with no delimiters, and stdout flushes in chunks while
 * a failing command's stderr goes straight through. They are the difference
 * between reading a deploy failure and guessing at it.
 *
 * They also broke this. `echo "preStart: migrate"` matched the search for the
 * migrate step, so the backup was derived from the echo, could not be, and was
 * skipped with a warning nobody was watching for. A production database was
 * migrated with no dump in front of it because of a log line, and the deploy
 * reported success.
 */
describe('finding the migrate step among the noise', () => {
  const withMarkers = () => ({
    main: {
      start: 'bun serve.js',
      preStart: [
        'echo "[app] preStart: install"',
        'bun install --frozen-lockfile',
        'echo "[app] preStart: migrate"',
        'bun node_modules/@stacksjs/buddy/dist/cli.js migrate',
        'echo "[app] preStart: done"',
      ],
    },
  })

  it('takes the dump even when an echo announces the migration first', () => {
    const out = applyPreMigrationBackup(withMarkers(), BACKUPS)
    const preStart: string[] = out.main.preStart

    expect(preStart.some(cmd => /\bdb:backup\b/.test(cmd))).toBe(true)
  })

  it('puts the dump before the command that migrates, not before the echo', () => {
    // In front of the echo would still be before the migration, but it would
    // also mean the backup was derived from a line that does not run anything.
    // The ordering is the observable part; deriving it correctly is the point.
    const preStart: string[] = applyPreMigrationBackup(withMarkers(), BACKUPS).main.preStart

    const backupAt = preStart.findIndex(cmd => /\bdb:backup\b/.test(cmd))
    const migrateAt = preStart.findIndex(cmd => /cli\.js migrate$/.test(cmd))

    expect(backupAt).toBeGreaterThan(-1)
    expect(migrateAt).toBeGreaterThan(backupAt)
  })

  it('reuses the real invocation, not the text of the announcement', () => {
    const preStart: string[] = applyPreMigrationBackup(withMarkers(), BACKUPS).main.preStart
    const backup = preStart.find(cmd => /\bdb:backup\b/.test(cmd)) ?? ''

    expect(backup).toContain('node_modules/@stacksjs/buddy/dist/cli.js')
    expect(backup).not.toContain('echo')
  })

  it('still finds nothing to do when only an echo mentions migrating', () => {
    // A site that announces a migration it never runs owns no database, and
    // splicing a dump into it would back up nothing on a schedule nobody asked
    // for.
    const noisy = {
      main: { start: 'bun serve.js', preStart: ['echo "no migrate here"', 'bun install'] },
    }

    expect(applyPreMigrationBackup(noisy, BACKUPS)).toEqual(noisy)
  })

  it('is not fooled by a single-quoted marker either', () => {
    const singleQuoted = {
      main: {
        start: 'bun serve.js',
        preStart: [
          `echo '[app] preStart: migrate'`,
          'bun node_modules/@stacksjs/buddy/dist/cli.js migrate',
        ],
      },
    }

    const preStart: string[] = applyPreMigrationBackup(singleQuoted, BACKUPS).main.preStart
    const backup = preStart.find(cmd => /\bdb:backup\b/.test(cmd)) ?? ''

    expect(backup).toContain('cli.js')
    expect(backup).not.toContain('echo')
  })
})

/**
 * A migrate step is often wrapped — a retry loop, a `cd &&`, a guard. Taking
 * everything ahead of the subcommand swallowed that wrapper and produced a
 * fragment: `ok=0; for i in 1 2 3; do ./buddy`. The backup command built from it
 * opened a `for … do` nothing closed, and splicing that into the deploy script
 * made bash reject the entire script with `syntax error: unexpected end of
 * file` — reported against the last line, hundreds of lines from the cause, and
 * only after the release had installed, built and bundled.
 */
describe('buddyInvocationFrom: the shell around the invocation', () => {
  it('takes the invocation out of a retry loop rather than the loop', () => {
    const migrate = 'ok=0; for i in 1 2 3; do ./buddy migrate < /dev/null && ok=1 && break; echo retrying; sleep 10; done; [ "$ok" = 1 ]'

    expect(buddyInvocationFrom(migrate)).toBe('./buddy')
  })

  it('never returns a fragment that opens a compound command', () => {
    const wrapped = [
      'ok=0; for i in 1 2 3; do ./buddy migrate; done',
      'cd /srv/app && ./buddy migrate',
      'if [ -f .env ]; then ./buddy migrate; fi',
      'APP_ENV=production ./buddy migrate',
      './buddy db:wait && ./buddy migrate',
    ]

    for (const command of wrapped) {
      const invocation = buddyInvocationFrom(command)
      expect(invocation).toBeDefined()
      // Whatever comes back has to be a command on its own.
      expect(invocation).not.toMatch(/[;&|<>()`]/)
      expect(invocation!.split(/\s+/)).not.toContain('do')
      expect(invocation!.split(/\s+/)).not.toContain('then')
    }
  })

  it('keeps a multi-token invocation that is genuinely all argument', () => {
    expect(buddyInvocationFrom('bun --conditions development storage/framework/core/buddy/src/cli.ts migrate'))
      .toBe('bun --conditions development storage/framework/core/buddy/src/cli.ts')
  })

  it('still refuses a migrate step that is not a buddy call', () => {
    expect(buddyInvocationFrom('bun run migrate')).toBeUndefined()
    expect(buddyInvocationFrom('./deploy.sh')).toBeUndefined()
  })

  it('produces a backup command bash can parse', () => {
    const migrate = 'ok=0; for i in 1 2 3; do ./buddy migrate && ok=1 && break; sleep 10; done; [ "$ok" = 1 ]'
    const backup = preMigrationBackupCommand('/var/backups', migrate)!

    expect(backup).toBe('./buddy db:backup --before-migrations --out /var/backups')
    expect(() => Bun.spawnSync(['bash', '-n', '-c', backup])).not.toThrow()
    expect(Bun.spawnSync(['bash', '-n', '-c', backup]).exitCode).toBe(0)
  })
})

describe('the backups a release takes on the box (stacksjs/stacks#3617)', () => {
  it('tells every server site where the shared dumps are, and leaves one that chose alone', () => {
    const chosen = { ...sites(), api: { ...sites().api, env: { DB_BACKUP_DIR: '/mnt/dumps' } } }
    const out = applySharedBackupDir(chosen, BACKUPS)

    expect(out.main.env.DB_BACKUP_DIR).toBe('/var/www/acme-shared/backups')
    expect(out.api.env.DB_BACKUP_DIR).toBe('/mnt/dumps')
    // A static site runs nothing that could take or restore a dump.
    expect(out.docs).toEqual(sites().docs)
  })

  it('refuses a release whose dumps the policy would stop, before it is uploaded', () => {
    const policy = { encrypt: true, requireDestination: true }
    const key = generateBackupKey()

    expect(deployBackupProblems(policy, {}, { DB_BACKUP_KEY: key, DB_BACKUP_DESTINATION: 'disk://backups' }, 'production')).toEqual([])
    expect(deployBackupProblems(policy, { backups: { key, destination: 's3://bucket/app' } }, {}, 'production')).toEqual([])
    // Staging needs the key and not the offsite copy.
    expect(deployBackupProblems(policy, {}, { DB_BACKUP_KEY: key }, 'staging')).toEqual([])

    const missing = deployBackupProblems(policy, {}, {}, 'production')
    expect(missing).toHaveLength(2)
    expect(missing[0]).toContain('buddy db:backup-key')
    expect(missing[1]).toContain('DB_BACKUP_DESTINATION')
    // APP_ENV in the release says what the box will think it is.
    expect(deployBackupProblems(policy, {}, { DB_BACKUP_KEY: key, APP_ENV: 'production' }, 'staging')).toHaveLength(1)
    expect(deployBackupProblems(policy, {}, { DB_BACKUP_KEY: 'base64:short' }, 'staging')[0]).toContain('DB_BACKUP_KEY must be')
    expect(deployBackupProblems({ encrypt: false, requireDestination: false }, {}, {}, 'production')).toEqual([])
  })

  it('is checked with the deploy\'s other refusals, against the release\'s environment', () => {
    const source = readFileSync(join(import.meta.dir, '../src/commands/deploy.ts'), 'utf8')
    expect(source).toContain('const backupProblems = args.execution === \'preview\'')
    expect(source).toContain('deployBackupProblems(backupPolicy, (stacksConfig as { database?: unknown }).database, resolvedDeployEnv, environment)')
    expect(source).toContain('backupPolicy.schedule || backupPolicy.restoreTest || defaultJobs.length > 0,')
    const call = source.indexOf('applySharedBackupDir(\n      applyScheduledWork(')
    expect(call).toBeGreaterThan(-1)
    expect(call).toBeLessThan(source.indexOf('const backupProblems'))
  })
})

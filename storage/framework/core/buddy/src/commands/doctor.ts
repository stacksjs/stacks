import type { CLI } from '@stacksjs/types'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { bold, dim, green, intro, log, onUnknownSubcommand, red, yellow } from '@stacksjs/cli'
import { inspectDefaultsProvenance, installedDefaultsVersion, path, usesVendoredDefaults } from '@stacksjs/path'
import { isSupportedBunVersion, isVersionGreaterThanOrEqual, minimumBunVersion } from '@stacksjs/utils'
import {
  checkAppKeyEntropy,
  checkAutoImportsParity,
  checkConfigValidity,
  checkDependencyHygiene,
  checkDiskSpace,
  checkEnvParity,
  checkModelSnapshotFreshness,
  checkNativeShimDuplication,
  checkRouteFileHygiene,
  checkStaleSecurityOverrides,
  checkTestSetupHygiene,
  evaluateMigrationLedgerCheck,
} from '../doctor-checks'
import { FEATURE_NAMES, featurePathsPresent } from './features'

export type HealthCheckStatus = 'pass' | 'warn' | 'fail'

export interface HealthCheck {
  readonly name: string
  readonly status: HealthCheckStatus
  readonly message: string
}

export interface ProductionEnvInput {
  readonly APP_ENV?: string
  readonly DEBUG?: string
  readonly APP_DEBUG?: string
  readonly APP_KEY?: string
  readonly APP_URL?: string
  readonly DB_CONNECTION?: string
  readonly CACHE_DRIVER?: string
  readonly SESSION_DRIVER?: string
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0'] as const)
const PLACEHOLDER_KEYS = new Set(['changeme', 'secret', 'your-app-key', 'base64:'] as const)

/**
 * Evaluate production-readiness invariants from environment values without
 * side effects, so both `buddy doctor --production` and unit tests exercise
 * the exact same checks.
 */
export function evaluateProductionReadiness(env: ProductionEnvInput): readonly HealthCheck[] {
  const checks: HealthCheck[] = []

  // 1. APP_KEY strength
  const rawKey = (env.APP_KEY ?? '').trim()
  const keyBody = rawKey.startsWith('base64:') ? rawKey.slice(7) : rawKey

  if (!rawKey || PLACEHOLDER_KEYS.has(rawKey.toLowerCase() as 'changeme') || keyBody.length < 32) {
    checks.push({
      name: 'Production APP_KEY',
      status: 'fail',
      message: 'APP_KEY is missing, a placeholder, or shorter than 32 characters. Run `./buddy key:generate`.',
    })
  }
  else {
    checks.push({
      name: 'Production APP_KEY',
      status: 'pass',
      message: 'Strong APP_KEY configured',
    })
  }

  // 2. DEBUG / APP_DEBUG disabled (Stacks .env uses DEBUG; APP_DEBUG also accepted)
  const isDebugTruthy = (value?: string) => {
    const normalized = (value ?? '').trim().toLowerCase()
    return normalized === 'true' || normalized === '1' || normalized === 'yes'
  }

  if (isDebugTruthy(env.DEBUG) || isDebugTruthy(env.APP_DEBUG)) {
    const enabledKey = isDebugTruthy(env.DEBUG) ? 'DEBUG' : 'APP_DEBUG'
    checks.push({
      name: 'Production APP_DEBUG',
      status: 'fail',
      message: `${enabledKey} is enabled; disable it (\`${enabledKey}=false\`) to prevent leaking stack traces and secrets.`,
    })
  }
  else {
    checks.push({
      name: 'Production APP_DEBUG',
      status: 'pass',
      message: 'DEBUG is disabled',
    })
  }

  // 3. APP_URL must be public HTTPS
  const rawUrl = (env.APP_URL ?? '').trim()

  if (!rawUrl) {
    checks.push({
      name: 'Production APP_URL',
      status: 'fail',
      message: 'APP_URL is unset; set an `https://` public origin so signed URLs and Secure cookies work properly.',
    })
  }
  else {
    try {
      const parsed = new URL(rawUrl)
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')

      if (parsed.protocol !== 'https:') {
        checks.push({
          name: 'Production APP_URL',
          status: 'fail',
          message: `APP_URL uses "${parsed.protocol}" instead of "https:".`,
        })
      }
      else if (LOOPBACK_HOSTS.has(host as 'localhost') || host.endsWith('.localhost')) {
        checks.push({
          name: 'Production APP_URL',
          status: 'fail',
          message: `APP_URL points to loopback host "${host}" instead of a public domain.`,
        })
      }
      else {
        checks.push({
          name: 'Production APP_URL',
          status: 'pass',
          message: `Public HTTPS origin configured (${parsed.origin})`,
        })
      }
    }
    catch {
      checks.push({
        name: 'Production APP_URL',
        status: 'fail',
        message: `APP_URL "${rawUrl}" is not a valid URL.`,
      })
    }
  }

  // 4. APP_ENV
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase()

  if (appEnv !== 'production' && appEnv !== 'prod') {
    checks.push({
      name: 'Production APP_ENV',
      status: 'warn',
      message: `APP_ENV is "${appEnv || '(unset)'}" rather than "production".`,
    })
  }
  else {
    checks.push({
      name: 'Production APP_ENV',
      status: 'pass',
      message: 'APP_ENV=production',
    })
  }

  // 5. DB_CONNECTION
  const dbConn = (env.DB_CONNECTION ?? '').trim().toLowerCase()

  if (!dbConn) {
    checks.push({
      name: 'Production Database',
      status: 'warn',
      message: 'DB_CONNECTION is unset; explicitly configure sqlite, postgres, or mysql for production.',
    })
  }
  else {
    checks.push({
      name: 'Production Database',
      status: 'pass',
      message: `DB_CONNECTION=${dbConn}`,
    })
  }

  // 6. Memory cache/session advisory
  const cacheDriver = (env.CACHE_DRIVER ?? '').trim().toLowerCase()
  const sessionDriver = (env.SESSION_DRIVER ?? '').trim().toLowerCase()

  if (cacheDriver === 'memory' || sessionDriver === 'memory') {
    checks.push({
      name: 'Production State',
      status: 'warn',
      message: 'In-memory cache or session driver is configured; state is lost on restart and not shared across workers.',
    })
  }

  return checks
}

/**
 * The minimum SQLite version required to run Stacks. Keep in sync with
 * the `system.sqlite` range in the root `package.json` and the
 * prerequisites in the README and docs.
 */
const minimumSqliteVersion = '3.47.2'

/**
 * Throw inside a probe fn to record a warning instead of a failure.
 * Used when a check cannot run to completion (e.g. the driver exposes
 * no raw query method, so there is nothing to probe with) or when the
 * finding is advisory rather than fatal (e.g. a busy dev port).
 */
class ProbeWarning extends Error {}

/**
 * Run a check that may throw, recording the result in `checks`. Each
 * probe gets a 2-second budget — long enough to catch transient
 * latency, short enough that `buddy doctor` returns in a few seconds
 * even when every dependency is dead. Throwing a `ProbeWarning`
 * records a warning instead of a failure.
 */
async function probe(
  checks: HealthCheck[],
  name: string,
  fn: () => Promise<string>,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now()
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)

  try {
    const message = await Promise.race([
      fn(),
      new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(new Error(`timed out (>${Math.round(timeoutMs / 1000)}s)`)))),
    ])
    checks.push({ name, status: 'pass', message: `${message} (${Date.now() - start}ms)` })
  }
  catch (err) {
    checks.push({
      name,
      status: err instanceof ProbeWarning ? 'warn' : 'fail',
      message: err instanceof Error ? err.message : String(err),
    })
  }
  finally {
    // Clear on every path: on a fast failure the pending timer would
    // otherwise keep the event loop alive until it fires.
    clearTimeout(timer)
  }
}

/**
 * The mail DNS checks (see ../mail-dns-health.ts), or one "skipped" line for
 * an app that does not run its own mail. Always against production: that is
 * the environment whose deploy publishes the records.
 */
async function mailDnsChecks(): Promise<HealthCheck[]> {
  const { hasExplicitEmailConfig, declaredDnsProvider, loadTsCloudConfig } = await import('./deploy')
  if (!hasExplicitEmailConfig())
    return [{ name: 'Mail DNS', status: 'pass', message: 'No config/email.ts (skipped)' }]

  const { email, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  const cfg = (email ?? {}) as { domain?: string, from?: { address?: string }, server?: { enabled?: boolean, postmaster?: unknown, dmarc?: { policy?: unknown } } }
  if (cfg.server?.enabled !== true)
    return [{ name: 'Mail DNS', status: 'pass', message: 'email.server.enabled is off (skipped)' }]

  const { describeMailDnsProvider, describeMailDnsRecords, describePostmaster, gatherMailDnsFacts, mailDomainFromConfig } = await import('../mail-dns-health')
  const { envFileForEnvironment, envFileKeys } = await import('../dns-credentials')
  const domain = mailDomainFromConfig(cfg)
  if (!domain)
    return [{ name: 'Mail DNS', status: 'warn', message: 'email.server.enabled is on but config/email.ts names no domain (set `domain` or a from-address)' }]

  const fs = await import('node:fs')
  const envFile = envFileForEnvironment('production')
  const envPath = resolve(process.cwd(), envFile)
  const fileKeys = fs.existsSync(envPath) ? envFileKeys(fs.readFileSync(envPath, 'utf8')) : new Set<string>()
  const dkimSelector = 'mail'

  const [declared, facts] = await Promise.all([
    loadTsCloudConfig('production').then(declaredDnsProvider).catch(() => undefined),
    gatherMailDnsFacts(domain, dkimSelector),
  ])

  return [
    { name: 'Mail DNS provider', ...describeMailDnsProvider({ domain, zone: facts.zone, nameservers: facts.nameservers, declared, fileKeys, envFile }) },
    { name: 'Mail DNS records', ...describeMailDnsRecords({ domain, records: facts.records, dkimSelector, dmarcPolicy: cfg.server?.dmarc?.policy, mxAddresses: facts.mxAddresses }) },
    { name: 'Postmaster Tools', ...describePostmaster(domain, cfg.server?.postmaster, facts.records.filter(record => record.type === 'TXT' && record.name === domain).map(record => record.content)) },
  ]
}

export function doctor(buddy: CLI): void {
  buddy
    .command('doctor', 'Run health checks on your Stacks installation')
    .option('--no-fail', 'Print results but always exit 0 (CI ramp-up)')
    .option('--production', 'Also enforce production readiness invariants (APP_KEY, APP_DEBUG, HTTPS APP_URL, drivers)')
    .action(async (options?: { readonly fail?: boolean, readonly production?: boolean, readonly verbose?: boolean }) => {
      log.debug('Running `buddy doctor` ...')
      await intro('buddy doctor')

      const checks: HealthCheck[] = []

      if (options?.production) {
        checks.push(...evaluateProductionReadiness({
          APP_ENV: process.env.APP_ENV,
          DEBUG: process.env.DEBUG,
          APP_DEBUG: process.env.APP_DEBUG,
          APP_KEY: process.env.APP_KEY,
          APP_URL: process.env.APP_URL,
          DB_CONNECTION: process.env.DB_CONNECTION,
          CACHE_DRIVER: process.env.CACHE_DRIVER,
          SESSION_DRIVER: process.env.SESSION_DRIVER,
        }))
      }

      // A node_modules that belongs to a different project
      //
      // Symlinking node_modules at another checkout is an easy way to skip an
      // install, and it quietly makes every resolution — and every subsequent
      // `bun install` — belong to that other project. It is invisible: the app
      // runs, tests pass, and then a lockfile-driven CI resolves something
      // else entirely and nobody can reproduce it locally.
      const modulesPath = resolve(process.cwd(), 'node_modules')

      try {
        if (lstatSync(modulesPath).isSymbolicLink()) {
          const target = resolve(process.cwd(), readlinkSync(modulesPath))
          const insideProject = target.startsWith(`${resolve(process.cwd())}/`)

          checks.push({
            name: 'Dependency tree',
            status: insideProject ? 'warn' : 'fail',
            message: insideProject
              ? `node_modules is a symlink to ${target}`
              : `node_modules is a symlink to ${target}, which belongs to another project - installs here mutate it, and what runs locally is not what the lockfile resolves. Remove the link and run \`bun install\`.`,
          })
        }
        else {
          checks.push({ name: 'Dependency tree', status: 'pass', message: 'node_modules is this project\'s own' })
        }
      }
      catch {
        checks.push({
          name: 'Dependency tree',
          status: 'warn',
          message: 'node_modules is missing - run `bun install`',
        })
      }

      // More than one copy of STX (stacksjs/stacks#3260). Installs cleanly and
      // runs, with pages that find no routes or components.
      {
        const { describeStxCopies, findStxCopies } = await import('../stx-copies')
        const report = describeStxCopies(findStxCopies(resolve(process.cwd())))
        if (report)
          checks.push({ name: 'STX packages', ...report })
      }

      // A page's form that its action's rules refuse however it is filled in
      // (stacksjs/stacks#3311): an object, a required checkbox, an option the
      // rule does not allow.
      try {
        const { collectFormRuleReport } = await import('../form-rules')
        checks.push({ name: 'Form rules', ...await collectFormRuleReport(resolve(process.cwd())) })
      }
      catch (error) {
        checks.push({ name: 'Form rules', status: 'warn', message: `The forms could not be checked against their routes: ${error instanceof Error ? error.message : String(error)}` })
      }

      // Project hygiene: declarative routes, modern test bootstrap, dependency
      // conventions (better-dx / catalog / hoisted), and native shim checks.
      const projectCwd = resolve(process.cwd())
      checks.push(
        checkRouteFileHygiene({ cwd: projectCwd }),
        checkTestSetupHygiene({ cwd: projectCwd }),
        checkDependencyHygiene({ cwd: projectCwd }),
        checkNativeShimDuplication({ cwd: projectCwd }),
        checkAutoImportsParity({ cwd: projectCwd }),
        checkStaleSecurityOverrides({ cwd: projectCwd }),
      )

      // Obsolete scaffold dependency declarations (stacksjs/stacks#2919).
      const depsPath = resolve(process.cwd(), 'config/deps.ts')

      if (existsSync(depsPath)) {
        const { describeSystemDependencies } = await import('../system-dependencies')
        checks.push({ name: 'System dependencies', ...describeSystemDependencies(readFileSync(depsPath, 'utf8')) })
      }

      // Framework defaults that are older than the package they came from
      //
      // `storage/framework/defaults` is the copy that executes — the generated
      // auto-import barrel reaches into it by relative path — and only
      // `buddy upgrade` writes it. Bump `stacks` in package.json and
      // `bun install`, which is how anyone moves a dependency, and the package
      // advances while the vendored tree stays put. Nothing else compares them,
      // so an app can run month-old framework code against a current install
      // and the only symptom is a ReferenceError naming an internal symbol.
      await probe(checks, 'Framework defaults', async () => {
        const { measureDefaultsDrift, summarizeStructureChanges } = await import('@stacksjs/actions')
        const root = resolve(process.cwd())
        const skew = inspectDefaultsProvenance(root)

        if (skew.status === 'not-applicable') {
          // A link to the package, the layout `buddy new` sets up: there is no
          // copy to compare, which is the point of it.
          if (!usesVendoredDefaults(root) && installedDefaultsVersion(root))
            return `Runs @stacksjs/defaults ${installedDefaultsVersion(root)} from node_modules (not vendored)`

          return 'Not a package-managed project (nothing to compare)'
        }

        // Exact counts here. `doctor` is the command you run to get a number,
        // and a full comparison of the tree costs well under a second.
        const drift = measureDefaultsDrift(root) ?? []
        const synced = skew.syncedAt ? `, synced ${skew.syncedAt.slice(0, 10)}` : ''

        // Identical to the package, so the copy is only weight in the
        // repository: say how to stop carrying it.
        if (drift.length === 0)
          return `Vendored tree matches @stacksjs/defaults ${skew.installed}${synced}. \`buddy unpublish:defaults\` drops the copy from the repository and runs the package instead`

        const counts = summarizeStructureChanges(drift)

        // A recorded version that disagrees with the installed one takes the
        // tree out of the resolution path, so the app is running what it
        // installed. Still a warning: the tree on disk is not what executes,
        // which is confusing to read and to debug against.
        if (skew.status === 'stale') {
          throw new ProbeWarning(
            `storage/framework/defaults is from ${skew.vendored} while @stacksjs/defaults ${skew.installed} is installed (${counts}). `
            + 'Boot resolves the package, so the tree on disk is not what runs. Run `buddy upgrade` to sync it.',
          )
        }

        // Unstamped, so the tree still wins and the app really is running it.
        // A file comparison cannot say whether that is age or a deliberate
        // local edit, so report it without failing the run.
        throw new ProbeWarning(
          `storage/framework/defaults differs from the installed @stacksjs/defaults ${skew.installed} (${counts}), and carries no record of what it was synced from. `
          + 'The app runs the vendored copy. Run `buddy upgrade` to sync it.',
        )
      }, 8000)

      // A route naming an action the framework no longer ships. `routes/` is
      // the app's own, so an upgrade that removes an action the scaffold's
      // routes pointed at leaves the route behind, and it surfaces only as a
      // `buddy test:types` failure or a 500 on the path (stacksjs/stacks#2056
      // removed `Actions/Buddy/CommandsAction` from under every older app).
      await probe(checks, 'Route actions', async () => {
        const { describeDanglingRouteActions, findDanglingRouteActions } = await import('@stacksjs/actions')
        const dangling = findDanglingRouteActions(resolve(process.cwd()))
        if (dangling.length === 0)
          return 'Every action a route names exists'

        throw new ProbeWarning(
          `${describeDanglingRouteActions(dangling).split('\n').join('; ')}. `
          + 'Point each route at an action that exists, or delete it. `buddy upgrade` removes the ones the scaffold wrote.',
        )
      })

      // An app/ copy of a security default (Csrf.ts, LoginAction.ts, ...) wins
      // resolution for good, so framework security fixes to it never run.
      await probe(checks, 'Security overrides', async () => {
        const { findShadowedSecurityDefaults, frameworkDefaultsDir, SHADOWED_DEFAULT_REVIEW_MARKER } = await import('@stacksjs/server')
        const defaultsDir = frameworkDefaultsDir('app')
        if (!defaultsDir)
          return 'No framework defaults to compare against'

        const shadowed = findShadowedSecurityDefaults(path.appPath(), defaultsDir)
        if (shadowed.length === 0)
          return 'No app/ file shadows a framework security default'

        const identical = shadowed.filter(entry => entry.kind === 'identical').map(entry => `app/${entry.path}`)
        const modified = shadowed.filter(entry => entry.kind === 'modified').map(entry => `app/${entry.path} (${SHADOWED_DEFAULT_REVIEW_MARKER} ${entry.fingerprint})`)
        throw new ProbeWarning([
          identical.length ? `Unchanged copies, delete to receive security fixes: ${identical.join(', ')}.` : '',
          modified.length ? `Differ from the current default, review and mark reviewed: ${modified.join(', ')}.` : '',
        ].filter(Boolean).join(' '))
      })

      // Check Bun version against the framework minimum
      const bunVersion = process.versions.bun

      if (bunVersion && isSupportedBunVersion(bunVersion)) {
        checks.push({
          name: 'Bun Runtime',
          status: 'pass',
          message: `v${bunVersion}`,
        })
      }
      else if (bunVersion) {
        checks.push({
          name: 'Bun Runtime',
          status: 'fail',
          message: `v${bunVersion} (requires v${minimumBunVersion} or later, run: bun upgrade)`,
        })
      }
      else {
        checks.push({
          name: 'Bun Runtime',
          status: 'fail',
          message: 'Not found',
        })
      }

      /*
       * The minimum above is not the whole story: `engines.bun` names one
       * exact Bun, because the lockfile format and the resolver both move
       * between releases. Installing with a different one that still clears
       * the minimum does not fail - it quietly writes a different bun.lock. On
       * a clean checkout of this repository, Bun 1.3.14 turned the pinned
       * 1.4.1's lockfile from version 2 to 1 and resolved three packages
       * differently, `@types/node` 26.5.0 down to 22.20.2 among them, which
       * changes what typechecks (#2533).
       *
       * A warning rather than a failure: the runtime is usable, and this is
       * about not committing a lockfile nobody asked for.
       */
      const { storage } = await import('@stacksjs/storage')

      try {
        const pinnedBun = ((await storage.readPackageJson('./package.json')) as { engines?: { bun?: string } }).engines?.bun

        if (pinnedBun && bunVersion && bunVersion !== pinnedBun) {
          checks.push({
            name: 'Pinned Bun',
            status: 'warn',
            message: `v${bunVersion} is not the pinned v${pinnedBun} (engines.bun). Installing rewrites bun.lock - use \`./pantry/.bin/bun install\`, the pinned toolchain this checkout already carries, and \`git checkout -- bun.lock\` if it already changed.`,
          })
        }
        else if (pinnedBun && bunVersion) {
          checks.push({ name: 'Pinned Bun', status: 'pass', message: `v${bunVersion} matches engines.bun` })
        }
      }
      catch {
        // No readable package.json; the check above already reports that.
      }

      // Check Node version (optional but nice to have)
      const nodeVersion = process.versions.node

      if (nodeVersion) {
        const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] || '0', 10)

        if (nodeMajor >= 18) {
          checks.push({
            name: 'Node.js',
            status: 'pass',
            message: `v${nodeVersion}`,
          })
        }
        else {
          checks.push({
            name: 'Node.js',
            status: 'warn',
            message: `v${nodeVersion} (v18+ recommended)`,
          })
        }
      }

      // Check package.json exists
      try {
        const pkg = await storage.readPackageJson('./package.json')

        if ((pkg).name) {
          checks.push({
            name: 'package.json',
            status: 'pass',
            message: `Found: ${(pkg).name}`,
          })
        }
      }
      catch {
        checks.push({
          name: 'package.json',
          status: 'fail',
          message: 'Not found in current directory',
        })
      }

      // Check for .env file
      try {
        await storage.readTextFile('.env')
        checks.push({
          name: '.env file',
          status: 'pass',
          message: 'Found',
        })
      }
      catch {
        checks.push({
          name: '.env file',
          status: 'warn',
          message: 'Not found (optional)',
        })
      }

      // Check .env vs .env.example key parity (never prints secret values)
      checks.push(checkEnvParity({ cwd: process.cwd(), verbose: Boolean(options?.verbose) }))

      // Check APP_KEY strength, placeholders, and byte entropy
      checks.push(checkAppKeyEntropy(process.env.APP_KEY, { production: Boolean(options?.production) }))

      // SQLite engine version (project requirement: >= 3.47.2, the
      // `system.sqlite` range in package.json). Stacks reaches SQLite
      // exclusively through Bun's embedded engine (bun:sqlite), so an
      // in-memory database reports the exact version every query will
      // run against, independent of the configured database file.
      await probe(checks, 'SQLite Engine', async () => {
        const { Database } = await import('bun:sqlite')
        const memory = new Database(':memory:')
        let version: string | undefined

        try {
          const row = memory.query('SELECT sqlite_version() AS version').get() as { version?: unknown } | null
          if (typeof row?.version === 'string')
            version = row.version
        }
        finally {
          memory.close()
        }

        if (!version)
          throw new ProbeWarning('could not read sqlite_version() (skipped)')
        if (!isVersionGreaterThanOrEqual(version, minimumSqliteVersion))
          throw new Error(`v${version} is below the required v${minimumSqliteVersion} (system.sqlite in package.json); upgrade Bun for a newer bundled SQLite`)

        return `v${version}`
      })

      // Database connectivity. Asserts an actual round-trip: run a real
      // query and inspect what comes back. The previous
      // `db.unsafe?.('SELECT 1')` passed vacuously when the driver
      // exposed no `unsafe` (the optional call no-ops) and never
      // verified a result. A driver without raw-query surface
      // downgrades the check to a warning (it cannot run); a query
      // that executes but yields nothing is a genuine failure.
      await probe(checks, 'Database', async () => {
        const { db } = await import('@stacksjs/database')
        type RawStatement = Promise<unknown> & { execute?: () => unknown }
        const unsafe = (db as { unsafe?: (query: string) => RawStatement }).unsafe
        if (typeof unsafe !== 'function')
          throw new ProbeWarning('driver exposes no raw query method (skipped)')

        const statement = unsafe('SELECT 1')
        if (!statement || (typeof statement.then !== 'function' && typeof statement.execute !== 'function'))
          throw new ProbeWarning('driver returned a non-executable statement (skipped)')

        const result = typeof statement.execute === 'function' ? await statement.execute() : await statement
        if (result === undefined || result === null)
          throw new Error('probe query returned no result')
        if (Array.isArray(result) && result.length === 0)
          throw new Error('probe query returned no rows')

        return 'Reachable'
      })

      // Foreign-key integrity (stacksjs/stacks#1916). Walks each
      // model's `belongsTo`, computes the implied FK, queries the
      // live database for the actual FK list, and reports any
      // declared-but-missing FK. Catches the silent fallout from
      // the pre-fix SQLite preprocessing pass — apps deployed on
      // SQLite have FK declarations in their models but no FKs in
      // the live schema. After the fix, this should always pass on
      // a freshly-migrated app.
      await probe(checks, 'Database FKs', async () => {
        const { auditForeignKeys } = await import('@stacksjs/database')
        const result = await auditForeignKeys()
        if (result.declared.length === 0) return 'No belongsTo declarations'
        // Same shape as the unique-index probe below: a constraint on a table
        // that was never migrated is noted, not counted as a failure.
        const skipped = result.absentTable.length > 0
          ? `, ${result.absentTable.length} on tables not migrated`
          : ''
        if (result.missing.length === 0) return `${result.declared.length} declared FKs all present${skipped}`
        // Compact list of the worst offenders — full output would
        // dwarf the rest of the doctor results on a large app.
        const sample = result.missing
          .slice(0, 5)
          .map(fk => `${fk.fromTable}.${fk.fromColumn} → ${fk.toTable}.${fk.toColumn}`)
          .join(', ')
        const more = result.missing.length > 5 ? ` (+${result.missing.length - 5} more)` : ''
        throw new Error(`${result.missing.length}/${result.declared.length} declared FKs missing from live schema: ${sample}${more}${skipped}. Run \`buddy migrate:fresh\` (will reset data) or \`buddy migrate\` against a clean DB.`)
      })

      // Unique-index drift (stacksjs/stacks#1952). Compares each
      // model's declared uniqueness (`unique: true` attributes /
      // indexes) against the live UNIQUE indexes, matched by column
      // set. Catches apps scaffolded during the stub era whose
      // unique-index migrations never ran. 10s budget — the audit
      // imports every model file, so cold caches exceed the 2s default.
      await probe(checks, 'Unique indexes', async () => {
        const { auditUniqueIndexes } = await import('@stacksjs/database')
        const result = await auditUniqueIndexes()
        if (!result.supported) return 'Dialect not audited (skipped)'

        const skipped = result.skippedTables.length > 0 ? `, ${result.skippedTables.length} tables skipped (not migrated)` : ''
        if (result.missing.length === 0) return `${result.declared.length} declared unique constraints all indexed${skipped}`

        const sample = result.missing
          .slice(0, 5)
          .map(u => `${u.table}.${u.columns.join('+')}`)
          .join(', ')
        const more = result.missing.length > 5 ? ` (+${result.missing.length - 5} more)` : ''
        const first = result.missing[0]
        if (!first) throw new Error('Unique-index audit reported missing entries without details')

        const example = `CREATE UNIQUE INDEX IF NOT EXISTS "${first.table}_${first.columns.join('_')}_unique" ON "${first.table}" ("${first.columns.join('", "')}")`
        throw new Error(`${result.missing.length}/${result.declared.length} declared unique constraints have no UNIQUE index: ${sample}${more}. Run \`buddy migrate\` (re-queues missing unique-index migrations, #1952) - dedupe duplicate rows first or migrate hard-fails; if no migration file exists run \`buddy generate:migrations\`, or create manually: ${example}`)
      }, 10000)

      // Migration ledger drift (stacksjs/stacks#2203). The `migrations`
      // table keys on the FILENAME, and regenerating the corpus from
      // the models renumbers every file — so an already-applied
      // migration reads as pending and everything after it queues
      // behind. The reported case ran that way for weeks and first
      // surfaced as a 500 in an unrelated feature panel. Nothing
      // compared the ledger to the schema, so nothing caught it; this
      // is that comparison. Read-only. 10s budget — it reads every
      // migration file and introspects the live schema.
      await probe(checks, 'Migration ledger', async () => {
        const { auditMigrationLedger } = await import('@stacksjs/database')
        const result = await auditMigrationLedger()
        if (!result.supported) return 'Dialect not audited (skipped)'
        if (result.entries.length === 0) return 'No migration files'

        const { counts, orphans } = result

        if (!result.drift) {
          const evaluated = evaluateMigrationLedgerCheck(result)
          if (evaluated.status === 'warn')
            throw new ProbeWarning(evaluated.message)

          return evaluated.message
        }

        const parts: string[] = []
        if (counts.stranded > 0) parts.push(`${counts.stranded} applied but unrecorded (would re-run)`)
        if (counts.partial > 0) parts.push(`${counts.partial} half-applied`)
        if (counts.reverted > 0) parts.push(`${counts.reverted} recorded but missing from the schema`)
        if (orphans.length > 0) parts.push(`${orphans.length} ledger row(s) with no file on disk`)

        const needsReapply = counts.reverted + counts.partial
        const repair = needsReapply > 0
          ? `\`buddy migrate:status --reconcile\` cannot repair ${needsReapply} of these - it never runs migration SQL, so it skips anything the schema is missing. Those need re-applying: \`buddy migrate:fresh\` (rebuilds from the corpus, RESETS DATA), or restore the database and re-run the missing files by hand.`
          : `Repair with \`buddy migrate:status --reconcile\`.`

        throw new Error(`Migration ledger has drifted: ${parts.join(', ')}. Inspect with \`buddy migrate:status\`. ${repair}`)
      }, 10000)

      // Stale model snapshots / ungenerated migrations
      checks.push(checkModelSnapshotFreshness({ cwd: process.cwd() }))

      // FK orphans (stacksjs/stacks#1951). FK enforcement flipped ON
      // against databases written under `foreign_keys = OFF`, so legacy
      // rows can reference parents that no longer exist. READ-ONLY scan
      // via `PRAGMA foreign_key_check`. 10s budget — O(all child rows).
      await probe(checks, 'FK orphans', async () => {
        const { findFkOrphans } = await import('@stacksjs/database')
        const result = await findFkOrphans()
        if (!result.supported) return 'Dialect not audited (skipped)'
        if (result.total === 0) return 'No orphan rows (PRAGMA foreign_key_check clean)'

        const sample = result.orphans
          .slice(0, 5)
          .map(o => `${o.table}.${o.column} → ${o.parent} (${o.count})`)
          .join(', ')
        const more = result.orphans.length > 5 ? ` (+${result.orphans.length - 5} more)` : ''
        const first = result.orphans[0]
        if (!first) throw new Error('Foreign-key audit reported orphan rows without details')

        throw new Error(`${result.total} orphan rows violate FKs: ${sample}${more}. Legacy rows written under foreign_keys=OFF (#1951). Review and clean manually, e.g. DELETE FROM ${first.table} WHERE ${first.column} IS NOT NULL AND ${first.column} NOT IN (SELECT id FROM ${first.parent}) - doctor never deletes data.`)
      }, 10000)

      // Cache connectivity
      await probe(checks, 'Cache', async () => {
        const { cache } = await import('@stacksjs/cache')
        const k = `__doctor_${Date.now()}`
        await cache.set(k, 1, 5)
        const v = await cache.get(k)
        await cache.del(k)
        if (v !== 1) throw new Error('round-trip failed')

        return 'Round-trip ok'
      })

      // Queue driver
      await probe(checks, 'Queue driver', async () => {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const driver = process.env.QUEUE_DRIVER?.trim()
          || process.env.QUEUE_CONNECTION?.trim()
          || (config as { queue?: { default?: string, driver?: string } }).queue?.default
          || (config as { queue?: { default?: string, driver?: string } }).queue?.driver
          || 'sync'
        return `Driver: ${driver}`
      })

      // Mail driver — just verify it's resolvable; don't actually send
      await probe(checks, 'Mail driver', async () => {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const driver = process.env.MAIL_MAILER?.trim()
          || process.env.MAIL_DRIVER?.trim()
          || (config as { email?: { default?: string, driver?: string } }).email?.default
          || (config as { email?: { default?: string, driver?: string } }).email?.driver
          || 'log'
        return `Driver: ${driver}`
      })

      // Mail DNS for an app that runs its own mail (`email.server.enabled`).
      //
      // `buddy deploy` publishes MX/SPF/DKIM/DMARC through whichever provider
      // holds the zone, and prints them "by hand" when no configured one does.
      // That is easy to miss for months - stacksjs.com's zone is on Cloudflare
      // and no deploy ever had a CLOUDFLARE_API_TOKEN - so this says it without
      // a deploy: which provider the nameservers name, whether its keys are in
      // .env.production (names only, never values), what public DNS actually
      // serves, and whether Postmaster Tools is set up. Public lookups only,
      // each with a short timeout; never SSH.
      {
        const budget = new Promise<HealthCheck[]>(resolve => setTimeout(() => resolve([{ name: 'Mail DNS', status: 'warn', message: 'DNS lookups timed out (>6s) (skipped)' }]), 6000).unref?.())
        checks.push(...await Promise.race([mailDnsChecks(), budget]).catch((err: unknown): HealthCheck[] => [{
          name: 'Mail DNS',
          status: 'warn',
          message: `Could not audit mail DNS: ${err instanceof Error ? err.message : String(err)}`,
        }]))
      }

      // Runtime directories — all of them live under storage/ now, and nothing
      // is left in the project root. Something still sitting at `.stx`,
      // `.ts-cloud` or `.stacks` means the one-time migration could not clear
      // it, so a tool may still be writing outside storage/.
      {
        const { ensureRuntimeDirectories, projectPath } = await import('@stacksjs/path')
        const leftover = ensureRuntimeDirectories().filter(entry => !entry.cleared)

        checks.push(leftover.length === 0
          ? { name: 'Runtime directories', status: 'pass', message: 'All under storage/' }
          : {
              name: 'Runtime directories',
              status: 'warn',
              message: `Still in the project root: ${leftover.map(entry => entry.legacy.slice(projectPath().length + 1)).join(', ')} - remove them so state stays under storage/`,
            })
      }

      // AWS credentials — only warn when the project uses AWS (cloud / SES / S3)
      const hasAwsCreds = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)
      const hasAwsRole = Boolean(process.env.AWS_PROFILE) || Boolean(process.env.AWS_ROLE_ARN)
      const usesAws = (process.env.CLOUD_DRIVER || process.env.CLOUD_PROVIDER || '').toLowerCase() === 'aws'
        || (process.env.MAIL_MAILER || '').toLowerCase() === 'ses'
        || (process.env.FILESYSTEM_DRIVER || '').toLowerCase() === 's3'

      if (hasAwsCreds || hasAwsRole) {
        checks.push({
          name: 'AWS credentials',
          status: 'pass',
          message: hasAwsCreds ? 'Static keys in env' : 'IAM role configured',
        })
      }
      else if (usesAws) {
        checks.push({
          name: 'AWS credentials',
          status: 'warn',
          message: 'Not configured (cloud / SES / S3 commands will fail)',
        })
      }
      else {
        checks.push({
          name: 'AWS credentials',
          status: 'pass',
          message: 'Not required (no AWS cloud, SES, or S3 driver active)',
        })
      }

      // Stateful services provisioned on the compute instance with nothing
      // backing them up. A warning rather than a failure: the app runs, and
      // whether that risk is acceptable is the operator's call. It is here
      // because the alternative is finding out the way the report that opened
      // stacksjs/stacks#2313 did, which is after the disk is gone.
      await probe(checks, 'Database backups', async () => {
        const fs = await import('node:fs')
        const cloudConfig = resolve(process.cwd(), 'config/cloud.ts')
        if (!fs.existsSync(cloudConfig))
          return 'No config/cloud.ts (skipped)'

        const { findUnbackedManagedServices, hasOffsiteBackupDestination, unbackedDataMessage } = await import('../unbacked-data')

        let tsCloud: unknown

        try {
          tsCloud = (await import(cloudConfig)).tsCloud
        }
        catch {
          // Evaluating config/cloud.ts can fail for reasons of its own (a
          // missing env var, a bad import). Not this probe's business to
          // report, and the deploy says it far more loudly.
          throw new ProbeWarning('could not read config/cloud.ts (skipped)')
        }

        const unbacked = findUnbackedManagedServices(tsCloud, await hasOffsiteBackupDestination())
        if (unbacked.length === 0)
          return 'No unbacked managed data services'

        throw new ProbeWarning(unbackedDataMessage(unbacked))
      })

      // .env decryption — verify enc: values can be decrypted with the
      // configured private key, if any are present. No-op when there
      // are no encrypted values or no key.
      await probe(checks, '.env decryption', async () => {
        const fs = await import('node:fs')
        if (!fs.existsSync('.env')) return 'No .env (skipped)'

        const content = fs.readFileSync('.env', 'utf8')
        if (!/(?:^|=)(?:enc|encrypted):/m.test(content)) return 'No encrypted values'

        const privateKey = process.env.DOTENV_PRIVATE_KEY
        if (!privateKey) throw new Error('Encrypted values present but DOTENV_PRIVATE_KEY is unset')

        const { parse } = await import('@stacksjs/env')
        const { errors } = parse(content, { privateKey })
        if (errors.length > 0) throw new Error(errors.join('; '))

        return 'All encrypted values decrypt cleanly'
      })

      // Storage credentials — if the default disk is `s3`, the AWS env vars
      // need to be present, otherwise every upload action throws on first
      // use. Warn loudly so the developer notices before the first upload
      // attempt rather than in a stacktrace. See stacksjs/stacks#1856.
      try {
        const { filesystems, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const driver = process.env.STORAGE_DRIVER?.trim()
          || process.env.FILESYSTEM_DISK?.trim()
          || process.env.FILESYSTEM_DRIVER?.trim()
          || (filesystems as { driver?: string }).driver
          || 'local'

        if (driver === 's3') {
          const bucket = process.env.AWS_S3_BUCKET
            || process.env.AWS_BUCKET
            || process.env.S3_BUCKET
            || (filesystems as { s3?: { bucket?: string } }).s3?.bucket
          const accessKeyId = process.env.AWS_ACCESS_KEY_ID
          const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY
          const missing: string[] = []
          if (!bucket) missing.push('AWS_BUCKET (or AWS_S3_BUCKET / S3_BUCKET)')
          if (!accessKeyId) missing.push('AWS_ACCESS_KEY_ID')
          if (!secretAccessKey) missing.push('AWS_SECRET_ACCESS_KEY')

          if (missing.length > 0) {
            checks.push({
              name: 'Storage credentials',
              status: 'warn',
              message: `Default disk is 's3' but missing: ${missing.join(', ')}. Uploads will throw on first use.`,
            })
          }
          else {
            checks.push({
              name: 'Storage credentials',
              status: 'pass',
              message: 's3 default disk has bucket + AWS credentials',
            })
          }
        }
        else {
          checks.push({
            name: 'Storage credentials',
            status: 'pass',
            message: `Default disk is '${driver}' (no remote credentials required)`,
          })
        }
      }
      catch (err) {
        checks.push({
          name: 'Storage credentials',
          status: 'warn',
          message: `Could not audit storage config: ${err instanceof Error ? err.message : String(err)}`,
        })
      }

      // Dev-domain overrides (rpx). A `buddy dev` session maps custom
      // domains to loopback through /etc/hosts lines and /etc/resolver
      // files. When a session dies without cleanup, those overrides
      // persist and keep hijacking the domain (production traffic
      // included) even though the proxy is long gone. Read-only audit:
      // doctor never edits system files, it only points at the exact
      // leftovers and their removal commands.
      try {
        if (process.platform !== 'darwin') {
          checks.push({ name: 'Dev domains (rpx)', status: 'pass', message: 'Not macOS (skipped)' })
        }
        else {
          const fs = await import('node:fs')
          const os = await import('node:os')
          const path = await import('node:path')

          const isAlive = (pid: number): boolean => {
            try {
              process.kill(pid, 0)
              return true
            }
            catch (err) {
              return (err as NodeJS.ErrnoException).code === 'EPERM'
            }
          }

          // Hosts a live dev session currently owns (registry is the
          // source of truth the rpx daemon routes from).
          const registryDir = path.join(os.homedir(), '.stacks', 'rpx', 'registry.d')
          const registered = new Set<string>()
          const deadRegistryFiles: string[] = []

          if (fs.existsSync(registryDir)) {
            for (const file of fs.readdirSync(registryDir)) {
              if (!file.endsWith('.json')) continue

              try {
                const entry = JSON.parse(fs.readFileSync(path.join(registryDir, file), 'utf8')) as { to?: string, pid?: number }
                if (entry.to && (entry.pid === undefined || isAlive(entry.pid)))
                  registered.add(entry.to.toLowerCase())
                if (typeof entry.pid === 'number' && !isAlive(entry.pid))
                  deadRegistryFiles.push(file)
              }
              catch { /* malformed entry: the daemon prunes it on its next sweep */ }
            }
          }

          const staleHosts = new Set<string>()
          const staleResolvers: string[] = []

          // /etc/hosts: rpx-owned loopback lines, pid-stamped
          // (`# rpx:pid=N`) or legacy `# Added by rpx` blocks.
          const hostsPath = '/etc/hosts'
          const hostsLines = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8').split('\n') : []

          for (let i = 0; i < hostsLines.length; i++) {
            const line = hostsLines[i] as string

            if (line.trim() === '# Added by rpx') {
              for (let j = i + 1; j < hostsLines.length; j++) {
                const blockLine = (hostsLines[j] as string).trim()
                if (blockLine === '' || blockLine.startsWith('#')) break

                const names = blockLine.split('#')[0]?.trim().split(/\s+/).slice(1) ?? []

                for (const name of names) {
                  if (!registered.has(name.toLowerCase()))
                    staleHosts.add(name)
                }
              }
              continue
            }

            const hash = line.indexOf('#')
            if (hash === -1) continue

            const marker = /^rpx(?::pid=(\d+))?$/.exec(line.slice(hash + 1).trim())
            if (!marker) continue

            const names = line.slice(0, hash).trim().split(/\s+/).slice(1)
            const pid = marker[1] ? Number.parseInt(marker[1], 10) : null
            const stale = pid !== null ? !isAlive(pid) : names.every(n => !registered.has(n.toLowerCase()))

            if (stale) {
              for (const name of names) staleHosts.add(name)
            }
          }

          // /etc/resolver/<domain>: rpx DNS files (nameserver 127.0.0.1,
          // port 15353) whose domain no live registry entry claims.
          const resolverDir = '/etc/resolver'

          if (fs.existsSync(resolverDir)) {
            for (const file of fs.readdirSync(resolverDir)) {
              try {
                const content = fs.readFileSync(path.join(resolverDir, file), 'utf8')
                if (!content.includes('127.0.0.1') || !content.includes('15353')) continue

                const domain = file.toLowerCase()
                const claimed = [...registered].some(host => host === domain || host.endsWith(`.${domain}`))
                if (!claimed)
                  staleResolvers.push(file)
              }
              catch { /* unreadable resolver file: skip */ }
            }
          }

          if (staleHosts.size > 0 || staleResolvers.length > 0 || deadRegistryFiles.length > 0) {
            const parts: string[] = []
            if (staleHosts.size > 0) parts.push(`hosts(${[...staleHosts].join(', ')})`)
            if (staleResolvers.length > 0) parts.push(`resolver(${staleResolvers.join(', ')})`)
            if (deadRegistryFiles.length > 0) parts.push(`registry(${deadRegistryFiles.join(', ')})`)
            checks.push({
              name: 'Dev domains (rpx)',
              status: 'warn',
              message: `Stale loopback overrides from dead dev sessions: ${parts.join(' ')}. These keep pointing the domain at 127.0.0.1. Remove with: sudo nano /etc/hosts; sudo rm /etc/resolver/<name>; rm ~/.stacks/rpx/registry.d/<file>. Updating @stacksjs/rpx lets the daemon sweep pid-stamped entries automatically.`,
            })
          }
          else {
            checks.push({ name: 'Dev domains (rpx)', status: 'pass', message: 'No stale dev-domain overrides' })
          }
        }
      }
      catch (err) {
        checks.push({
          name: 'Dev domains (rpx)',
          status: 'warn',
          message: `Could not audit dev-domain overrides: ${err instanceof Error ? err.message : String(err)}`,
        })
      }

      // Dev-port availability (stacksjs/stacks#2006). `buddy dev` binds
      // the frontend / API / docs ports on every run (dashboard too
      // when STACKS_DEV_DASHBOARD=1), reading the same env vars and
      // defaults as config/ports.ts. A listener left behind by a
      // killed session, or any unrelated process holding the port,
      // makes the next boot fail with an opaque EADDRINUSE. Read-only
      // probe: attempt a TCP connect on both loopback stacks; a
      // refused connection means the port is free. Stays sub-second:
      // loopback refuses instantly and each socket carries a 400ms
      // guard. A bind test would be unreliable here because
      // SO_REUSEADDR lets a wildcard bind succeed next to a stale
      // 127.0.0.1 listener.
      await probe(checks, 'Dev ports', async () => {
        const net = await import('node:net')
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const configured = (config.ports ?? {}) as unknown as Record<string, number | undefined>
        const targets = [
          { name: 'frontend', key: 'frontend', envVar: 'PORT', fallback: 3000 },
          { name: 'api', key: 'api', envVar: 'PORT_API', fallback: 3008 },
          { name: 'docs', key: 'docs', envVar: 'PORT_DOCS', fallback: 3006 },
          { name: 'dashboard', key: 'admin', envVar: 'PORT_ADMIN', fallback: 3002 },
        ].map(t => ({ ...t, port: Number(configured[t.key]) || t.fallback }))

        const canConnect = (port: number, host: string): Promise<boolean> => new Promise((resolve) => {
          const socket = net.createConnection({ port, host })
          socket.setTimeout(400)
          const done = (occupied: boolean) => {
            socket.destroy()
            resolve(occupied)
          }
          socket.once('connect', () => done(true))
          socket.once('timeout', () => done(false))
          socket.once('error', () => done(false))
        })

        const occupied = new Set<number>()
        await Promise.all([...new Set(targets.map(t => t.port))].map(async (port) => {
          if (await canConnect(port, '127.0.0.1') || await canConnect(port, '::1'))
            occupied.add(port)
        }))

        const busy = targets.filter(t => occupied.has(t.port))

        if (busy.length > 0) {
          const list = busy.map(t => `${t.name} :${t.port} (${t.envVar})`).join(', ')
          throw new ProbeWarning(`in use: ${list}. buddy dev will fail to bind; stop the process holding the port or set the override env var`)
        }

        return `All free: ${targets.map(t => `${t.name} :${t.port}`).join(', ')}`
      })

      // Feature scaffolding orphans — files belonging to a disabled feature
      // are still on disk. Spec: `./buddy doctor` should warn so the user
      // can decide whether to `<feature>:uninstall` (delete them) or
      // `<feature>:install` (re-enable). See stacksjs/stacks#1854.
      try {
        const { feature, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const orphans: Array<{ feature: string, count: number }> = []

        for (const name of FEATURE_NAMES) {
          if (feature(name)) continue

          const present = featurePathsPresent(name, undefined, { templateMatchesOnly: true })
          if (present.length > 0) orphans.push({ feature: name, count: present.length })
        }

        if (orphans.length > 0) {
          const summary = orphans
            .map(o => `${o.feature} (${o.count} path${o.count === 1 ? '' : 's'})`)
            .join(', ')
          checks.push({
            name: 'Feature scaffolding',
            status: 'warn',
            message: `Stamped files remain for disabled features: ${summary}. Run \`./buddy <feature>:uninstall\` to remove or \`<feature>:install\` to re-enable.`,
          })
        }
        else {
          checks.push({
            name: 'Feature scaffolding',
            status: 'pass',
            message: 'No orphan files for disabled features',
          })
        }
      }
      catch (err) {
        // Reading config can throw if the project's config tree is incomplete
        // (e.g., during scaffolding). Surface as a warn so doctor still
        // finishes the remaining probes.
        checks.push({
          name: 'Feature scaffolding',
          status: 'warn',
          message: `Could not audit feature scaffolding: ${err instanceof Error ? err.message : String(err)}`,
        })
      }

      // Run independent config validation and disk space checks concurrently.
      const [configCheck, diskCheck] = await Promise.all([
        checkConfigValidity(),
        checkDiskSpace({ path: process.cwd() }),
      ])
      checks.push(configCheck, diskCheck)

      // Display results
      log.info('')
      log.info(bold('Health Check Results:'))
      log.info(dim('─'.repeat(60)))
      log.info('')

      let hasFailures = false
      let hasWarnings = false

      for (const check of checks) {
        let statusIcon = ''
        let statusColor = (text: string) => text

        if (check.status === 'pass') {
          statusIcon = '✓'
          statusColor = green
        }
        else if (check.status === 'warn') {
          statusIcon = '⚠'
          statusColor = yellow
          hasWarnings = true
        }
        else {
          statusIcon = '✗'
          statusColor = red
          hasFailures = true
        }

        log.info(`${statusColor(statusIcon)} ${bold(check.name.padEnd(20))} ${dim(check.message)}`)
      }

      log.info('')
      log.info(dim('─'.repeat(60)))
      log.info('')

      // Summary
      if (hasFailures) {
        log.error('Some critical checks failed. Please address the issues above.')
        // `--no-fail` (options.fail === false) keeps exit 0 for CI ramp-up;
        // default behavior exits 1 so doctor gates upgrades/CI out of the box.
        if (options?.fail !== false) {
          // `log` writes asynchronously: exiting here without flushing threw
          // away the whole report, so a failing doctor printed nothing at all
          // and looked like a broken command rather than a failed check.
          await log.flush()
          process.exit(1)
        }
      }
      else if (hasWarnings) {
        log.info(yellow('Some checks have warnings. Your system should work but may have issues.'))
      }
      else {
        log.success(green('All checks passed! Your Stacks installation looks healthy.'))
      }

      log.info('')
      await log.flush()
    })

  onUnknownSubcommand(buddy, "doctor")
}

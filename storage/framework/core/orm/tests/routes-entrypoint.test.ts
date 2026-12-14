/**
 * How an installed app reaches the ORM route generator.
 *
 * The generator registers the CRUD endpoints a model's `useApi` trait declares.
 * The router loads it from `storage/framework/orm/routes.ts` — a file vendored
 * into every app — and that file re-exported `../core/orm/routes`, a path that
 * exists in this repository and nowhere else. So in every npm-installed app the
 * import threw, the loader fell through to a legacy path that was also absent,
 * and production logged "model useApi endpoints are unavailable" and served
 * none of them. Confirmed in a live app's journal before this was fixed.
 *
 * Build and import the published barrel as well as checking the route pointers.
 * Source-only assertions missed a minifier emitting an undeclared export.
 */

import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const orm = join(import.meta.dir, '..')
const framework = join(orm, '..', '..')

describe('the ORM routes entrypoint', () => {
  it('lives in src/, so the package build can emit it', () => {
    expect(existsSync(join(orm, 'src', 'routes.ts'))).toBe(true)
  })

  it('builds an importable barrel and publishes routes, registry, and trait subpaths', () => {
    // Without this there is nothing behind `@stacksjs/orm/routes`, and every
    // importer below resolves to a 404 the callers swallow.
    const validation = Bun.spawnSync({ cmd: [process.execPath, 'build.ts'], cwd: join(orm, '../validation'), stdout: 'pipe', stderr: 'pipe' })
    expect(validation.exitCode, validation.stderr.toString()).toBe(0)
    const build = Bun.spawnSync({ cmd: [process.execPath, 'build.ts'], cwd: orm, stdout: 'pipe', stderr: 'pipe' })
    expect(build.exitCode, build.stderr.toString()).toBe(0)
    for (const entry of ['index', 'routes', 'model-registry', 'traits/billable']) {
      expect(existsSync(join(orm, 'dist', `${entry}.js`))).toBe(true)
      expect(existsSync(join(orm, 'dist', `${entry}.d.ts`))).toBe(true)
    }
    const probe = Bun.spawnSync({
      cmd: [process.execPath, '-e', "const orm = await import('./dist/index.js'); if (typeof orm.defineModel !== 'function' || typeof orm.toPaginator !== 'function' || typeof orm.createAuditMethods !== 'function') throw new Error('Published ORM exports are missing')"],
      cwd: orm,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(probe.exitCode, probe.stderr.toString()).toBe(0)
    expect(readFileSync(join(orm, 'dist/index.d.ts'), 'utf8')).toContain("./models/User")
    expect(readFileSync(join(orm, 'dist/index.d.ts'), 'utf8')).not.toContain('../../../defaults/app/Models/')
  }, 30000)

  it('is what the vendored shim re-exports', () => {
    // The file the router loads first, in an app that has no core/ directory.
    const shim = readFileSync(join(framework, 'orm', 'routes.ts'), 'utf8')

    expect(shim).toContain(`from '@stacksjs/orm/routes'`)
    // The export, not the comment that explains why it is no longer that.
    expect(shim).not.toContain(`from '../core/orm/routes'`)
  })

  it('is still reachable at the legacy path for projects that predate the move', () => {
    const legacy = readFileSync(join(orm, 'routes.ts'), 'utf8')

    expect(legacy).toContain('./src/routes')
  })

  it('is tried by package name first, everywhere that ships in a package', () => {
    /*
     * `@stacksjs/server/dist/start.js` reaching for `../../orm/routes` names a
     * file that does not exist beside a published package — the relative form
     * only ever worked inside this repository. It stays as the FALLBACK,
     * because it is the only form that works on a clean checkout here, where
     * the package's dist has not been built yet: the release gate caught that
     * the moment the relative path was removed outright.
     */
    for (const file of [
      join(framework, 'core', 'server', 'src', 'start.ts'),
      join(framework, 'core', 'api', 'src', 'generate-openapi.ts'),
    ]) {
      const source = readFileSync(file, 'utf8')

      expect(source).toContain(`'@stacksjs/orm/routes'`)
      expect(source).toContain(`import('../../orm/routes')`)
    }
  })

  it('is the router last resort, so a stale vendored shim still recovers', () => {
    // An app scaffolded before this fix keeps its broken shim until it upgrades
    // its own files. The router should not leave it without endpoints.
    // The route import lives in route-discovery.ts, which the router loads
    // on first use rather than at startup (perf: split cold router modules).
    const router = readFileSync(join(framework, 'core', 'router', 'src', 'stacks-router.ts'), 'utf8')
    const discovery = readFileSync(join(framework, 'core', 'router', 'src', 'route-discovery.ts'), 'utf8')

    expect(router).toContain(`require('./route-discovery')`)
    expect(discovery).toContain(`'@stacksjs/orm/routes'`)
  })

  it('resolves the source route entry through each runtime TypeScript configuration', () => {
    // Public-export mappings may be explicit or use the package's own wildcard.
    // A fresh Bun process proves the mapping wins over the built dist fallback.
    for (const config of ['tsconfig.app.json', 'tsconfig.framework.json', 'core/tsconfig.json']) {
      const probe = Bun.spawnSync({
        cmd: [process.execPath, '--no-env-file', '--tsconfig-override', join(framework, config), '-e', "console.log(Bun.resolveSync('@stacksjs/orm/routes', process.cwd()))"],
        cwd: join(framework, '../..'),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(probe.exitCode, probe.stderr.toString()).toBe(0)
      expect(probe.stdout.toString().trim().split('\n')).toContain(join(orm, 'src/routes.ts'))
    }
  })
})

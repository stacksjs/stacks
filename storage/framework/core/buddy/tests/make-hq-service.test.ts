import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { HQ_MIGRATION_SUFFIX, hqServiceFiles, makeHqService, registerHqRoutes } from '../src/make-hq-service'

/**
 * `buddy make:hq-service` (stacksjs/stacks#3563): the files an HQ app writes
 * for its side of the connect contract, generated so they pass the package's
 * contract suite as they stand.
 */

// Inside the repository, so the generated files resolve `@stacksjs/*` the way
// an app's do.
const repoRoot = join(import.meta.dir, '../../../../..')
let projectRoot: string
beforeEach(() => {
  projectRoot = mkdtempSync(join(repoRoot, '.make-hq-service-'))
  mkdirSync(join(projectRoot, 'app'), { recursive: true })
  writeFileSync(join(projectRoot, 'app/Routes.ts'), `export * from '../storage/framework/defaults/app/Routes'\nexport { default } from '../storage/framework/defaults/app/Routes'\n`)
})
afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true })
})

describe('buddy make:hq-service', () => {
  test('writes the adapter, service, routes, approve page, migration and contract test', () => {
    const result = makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite', timestamp: 1_700_000_000_000 })
    expect(result.written).toEqual([
      'app/Hq/adapter.ts',
      'app/Hq/service.ts',
      'app/Actions/Hq/StartConnectAction.ts',
      'app/Actions/Hq/PollConnectAction.ts',
      'app/Actions/Hq/UsageAction.ts',
      'app/Actions/Hq/DescribeConnectAction.ts',
      'app/Actions/Hq/ApproveConnectAction.ts',
      'routes/hq.ts',
      'resources/views/cli/connect.stx',
      'tests/hq-service.test.ts',
      `database/migrations/1700000000000${HQ_MIGRATION_SUFFIX}`,
    ])
    expect(result.registeredRoutes).toBe(true)
    for (const file of result.written)
      expect(existsSync(join(projectRoot, file))).toBe(true)

    const routes = readFileSync(join(projectRoot, 'routes/hq.ts'), 'utf8')
    // Every route the CLI or the page calls, 1 route per line delegating to Actions/Hq/*.
    for (const path of ['/api/cli/connect\'', '/api/cli/connect/{code}\'', '/api/v1/usage\'', '/api/cli/connect/{code}/describe\'', '/api/cli/connect/{code}/approve\''])
      expect(routes).toContain(path)
    expect(routes.match(/'Actions\/Hq\/\w+Action'/g)).toHaveLength(5)
    expect(routes).not.toContain('=>')
    expect(routes.match(/\.rateLimit\(/g)).toHaveLength(5)
    expect(routes.match(/\.middleware\('auth'\)/g)).toHaveLength(2)
    expect(routes.match(/\.skipCsrf\(\)/g)).toHaveLength(1)

    // The approve page asks for the confirmation code and never renders one.
    const page = readFileSync(join(projectRoot, 'resources/views/cli/connect.stx'), 'utf8')
    expect(page).toContain('withCsrfHeader')
    expect(page).toContain('withConnectReturn')
    expect(page).not.toContain('confirmCode')
  })

  test('the generated contract test passes the HQ service contract as written', async () => {
    makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite' })
    const child = Bun.spawn([process.execPath, 'test', 'tests/hq-service.test.ts'], { cwd: projectRoot, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, APP_ENV: 'test' } })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const output = `${stdout}\n${stderr}`
    expect(code, output).toBe(0)
    expect(output).toMatch(/1[0-9] pass/)
    expect(output).toContain(' 0 fail')
  }, 60_000)

  test('running it again keeps every file, and --force rewrites them in place', () => {
    makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite', timestamp: 1 })
    writeFileSync(join(projectRoot, 'app/Hq/service.ts'), '// edited\n')
    const again = makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite', timestamp: 2 })
    expect(again.written).toEqual([])
    expect(again.kept).toHaveLength(11)
    expect(again.registeredRoutes).toBe(false)
    expect(readFileSync(join(projectRoot, 'app/Hq/service.ts'), 'utf8')).toBe('// edited\n')

    const forced = makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite', timestamp: 3, force: true })
    expect(forced.written).toHaveLength(11)
    expect(readFileSync(join(projectRoot, 'app/Hq/service.ts'), 'utf8')).toContain('createMapshqAdapter')
    // Still one migration, under its first name.
    expect(readdirSync(join(projectRoot, 'database/migrations'))).toEqual([`1${HQ_MIGRATION_SUFFIX}`])
  })

  test('a dry run lists the files and writes nothing', () => {
    const result = makeHqService({ projectRoot, name: 'mapshq', dialect: 'sqlite', dryRun: true })
    expect(result.written).toHaveLength(11)
    expect(result.registeredRoutes).toBe(true)
    expect(existsSync(join(projectRoot, 'app/Hq'))).toBe(false)
    expect(readFileSync(join(projectRoot, 'app/Routes.ts'), 'utf8')).not.toContain('hq:')
  })

  test('the migration uses the package\'s schema in the app\'s dialect', () => {
    const sqlite = hqServiceFiles('mapshq', 'sqlite')[`database/migrations/{timestamp}${HQ_MIGRATION_SUFFIX}`]!
    const postgres = hqServiceFiles('mapshq', 'postgres')[`database/migrations/{timestamp}${HQ_MIGRATION_SUFFIX}`]!
    for (const sql of [sqlite, postgres]) {
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS hq_connect_codes')
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS hq_projects')
      expect(sql).toContain('UNIQUE (owner_id, name_key)')
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS usage_counters')
    }
    expect(sqlite).toContain('updated_at DATETIME')
    expect(postgres).toContain('updated_at TIMESTAMPTZ')
  })

  test('refuses a name that is not lowercase letters and digits', () => {
    for (const name of ['', 'MapsHQ', 'maps-hq', '1hq', 'a'])
      expect(() => hqServiceFiles(name, 'sqlite')).toThrow()
  })
})

describe('registerHqRoutes()', () => {
  test('turns the framework re-export into a registry that spreads the defaults and adds hq', () => {
    expect(registerHqRoutes(projectRoot)).toBe(true)
    const routes = readFileSync(join(projectRoot, 'app/Routes.ts'), 'utf8')
    expect(routes).toContain('...defaults,')
    expect(routes).toContain(`hq: { path: 'hq', prefix: '' },`)
    expect(registerHqRoutes(projectRoot)).toBe(false)
  })

  test('adds hq to an app\'s own registry and leaves its entries alone', () => {
    writeFileSync(join(projectRoot, 'app/Routes.ts'), `export default {\n  api: 'api',\n  v1: { path: 'v1', prefix: 'v1' },\n} satisfies RouteRegistry\n`)
    expect(registerHqRoutes(projectRoot)).toBe(true)
    expect(readFileSync(join(projectRoot, 'app/Routes.ts'), 'utf8')).toBe(`export default {\n  hq: { path: 'hq', prefix: '' },\n  api: 'api',\n  v1: { path: 'v1', prefix: 'v1' },\n} satisfies RouteRegistry\n`)
  })

  test('leaves a registry that already mounts hq as it is', () => {
    const own = `export default {\n  hq: { path: 'hq', prefix: '' },\n}\n`
    writeFileSync(join(projectRoot, 'app/Routes.ts'), own)
    expect(registerHqRoutes(projectRoot)).toBe(false)
    expect(readFileSync(join(projectRoot, 'app/Routes.ts'), 'utf8')).toBe(own)
  })
})

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'
import { cli } from '@stacksjs/cli'
import { validateClientScript } from '@stacksjs/stx'
import {
  escapeCsvCell,
  serializeRowsToCsv,
  serializeRowsToNdjson,
} from '../../../defaults/app/Actions/Dashboard/Models/ModelExportAction'
import {
  filterAndPaginateAuditEntries,
  normalizeAuthAuditRow,
  normalizeModelAuditRow,
  summarizeAuditChainReports,
} from '../../../defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction'
import {
  computePercentile,
  formatBenchmarkSummary,
  parseHeaderList,
  runHttpBenchmark,
} from '../src/commands/bench'
import { diffEnvFiles, formatEnvDiffReport } from '../src/commands/env'
import { commandInventoryEntry } from '../src/commands/list'
import {
  generateContainerFiles,
  renderDockerCompose,
  renderDockerfile,
  renderFlyToml,
  renderRailwayToml,
} from '../src/container-templates'
import {
  planFleetRollingDeploy,
  resolveSshFleetTargets,
  verifyCutoverHealthWithRollback,
} from '../src/deploy-ssh-target'
import {
  checkAppKeyEntropy,
  checkConfigValidity,
  checkDiskSpace,
  checkEnvParity,
  checkModelSnapshotFreshness,
  evaluateMigrationLedgerCheck,
} from '../src/doctor-checks'
import { getCommandNames, getCommandsToLoad, loadCommand } from '../src/lazy-commands'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 3C Buddy lazy registry & command surface', () => {
  const commands = ['env:diff', 'bench', 'generate:docker'] as const

  it('registers env:diff, bench, and generate:docker in lazy-commands', () => {
    const names = new Set(getCommandNames())
    for (const cmd of commands) {
      expect(names.has(cmd), `missing "${cmd}" in lazy-commands`).toBe(true)
      expect(getCommandsToLoad([cmd])).toEqual([cmd])
    }
  })

  it('loads all new commands onto a CLI instance with expected options', async () => {
    const buddy = cli('buddy')
    for (const cmd of commands)
      expect(await loadCommand(cmd, buddy, true)).toBe(true)

    const byName = new Map(buddy.commands.map(c => [commandInventoryEntry(c).name, commandInventoryEntry(c)]))

    const envDiff = byName.get('env:diff')
    expect(envDiff).toBeDefined()
    expect(envDiff!.options.flatMap(o => o.flags)).toEqual(expect.arrayContaining(['example', 'env', 'json']))

    const benchCmd = byName.get('bench')
    expect(benchCmd).toBeDefined()
    expect(benchCmd!.options.flatMap(o => o.flags)).toEqual(
      expect.arrayContaining(['requests', 'concurrency', 'method', 'header', 'timeout', 'json']),
    )

    const genDocker = byName.get('generate:docker')
    expect(genDocker).toBeDefined()
    expect(genDocker!.options.flatMap(o => o.flags)).toEqual(
      expect.arrayContaining(['target', 'output', 'force', 'json']),
    )
  })
})

describe('Upgraded buddy doctor checks (doctor-checks.ts)', () => {
  it('1. checks .env vs .env.example parity without leaking secret values', () => {
    const inSync = checkEnvParity({
      exampleContent: 'APP_NAME=Stacks\nAPP_KEY=\nDB_CONNECTION=sqlite\n',
      envContent: 'APP_NAME=MyApp\nAPP_KEY=super-secret-value-xyz\nDB_CONNECTION=sqlite\n',
    })
    expect(inSync.status).toBe('pass')
    expect(inSync.message).not.toContain('super-secret-value-xyz')

    const missingKeys = checkEnvParity({
      exampleContent: 'APP_NAME=Stacks\nSTRIPE_SECRET=\nREDIS_HOST=127.0.0.1\n',
      envContent: 'APP_NAME=MyApp\nEXTRA_UNDOCUMENTED=top-secret-999\n',
    })
    expect(missingKeys.status).toBe('warn')
    expect(missingKeys.message).toContain('STRIPE_SECRET')
    expect(missingKeys.message).toContain('REDIS_HOST')
    expect(missingKeys.message).not.toContain('top-secret-999')

    const extraVerbose = checkEnvParity({
      exampleContent: 'APP_NAME=Stacks\n',
      envContent: 'APP_NAME=MyApp\nCUSTOM_FLAG=secret-flag-val\n',
      verbose: true,
    })
    expect(extraVerbose.status).toBe('pass')
    expect(extraVerbose.message).toContain('CUSTOM_FLAG')
    expect(extraVerbose.message).not.toContain('secret-flag-val')
  })

  it('2. detects placeholder and low-entropy APP_KEY outside and inside --production', () => {
    expect(checkAppKeyEntropy(undefined).status).toBe('fail')
    expect(checkAppKeyEntropy('').status).toBe('fail')

    for (const placeholder of ['changeme', 'secret', 'your-app-key', 'base64:']) {
      expect(checkAppKeyEntropy(placeholder, { production: false }).status).toBe('warn')
      expect(checkAppKeyEntropy(placeholder, { production: true }).status).toBe('fail')
    }

    // 32 zero bytes in base64 -> only 1 unique byte (<16)
    const lowEntropyBase64 = `base64:${Buffer.alloc(32, 0).toString('base64')}`
    expect(checkAppKeyEntropy(lowEntropyBase64, { production: false }).status).toBe('warn')
    expect(checkAppKeyEntropy(lowEntropyBase64, { production: true }).status).toBe('fail')

    // Cryptographically random 32-byte key -> >= 16 unique bytes
    const strongKey = `base64:${randomBytes(32).toString('base64')}`
    expect(checkAppKeyEntropy(strongKey, { production: false }).status).toBe('pass')
    expect(checkAppKeyEntropy(strongKey, { production: true }).status).toBe('pass')
  })

  it('3. surfaces pending unapplied migrations as a warning instead of silent pass', () => {
    const pending = evaluateMigrationLedgerCheck({
      supported: true,
      entries: [{}, {}, {}],
      drift: false,
      counts: { applied: 1, pending: 2, stranded: 0, partial: 0, reverted: 0 },
      orphans: [],
    })
    expect(pending.status).toBe('warn')
    expect(pending.message).toContain('2 pending migrations')
    expect(pending.message).toContain('./buddy migrate')

    const clean = evaluateMigrationLedgerCheck({
      supported: true,
      entries: [{}, {}],
      drift: false,
      counts: { applied: 2, pending: 0, stranded: 0, partial: 0, reverted: 0 },
      orphans: [],
    })
    expect(clean.status).toBe('pass')

    const drifted = evaluateMigrationLedgerCheck({
      supported: true,
      entries: [{}],
      drift: true,
      counts: { applied: 0, pending: 0, stranded: 1, partial: 0, reverted: 0 },
      orphans: [],
    })
    expect(drifted.status).toBe('fail')
  })

  it('4. detects stale model snapshots when app/Models/*.ts changed after snapshot', () => {
    const dir = makeTempDir('stacks-doctor-models-')
    const modelsDir = join(dir, 'app', 'Models')
    const dbDir = join(dir, 'database')
    mkdirSync(modelsDir, { recursive: true })
    mkdirSync(dbDir, { recursive: true })

    // No models -> skip/pass
    expect(checkModelSnapshotFreshness({ cwd: dir }).status).toBe('pass')

    // Model exists without snapshot -> warn
    const userModel = join(modelsDir, 'User.ts')
    writeFileSync(userModel, 'export default { name: "User" }\n')
    const noSnap = checkModelSnapshotFreshness({ cwd: dir })
    expect(noSnap.status).toBe('warn')
    expect(noSnap.message).toContain('generate:migrations')

    // Snapshot newer than model -> pass
    const snapshot = join(dbDir, 'model-snapshot.sqlite.json')
    writeFileSync(snapshot, '{}\n')
    const past = new Date(Date.now() - 60_000)
    const now = new Date()
    utimesSync(userModel, past, past)
    utimesSync(snapshot, now, now)
    expect(checkModelSnapshotFreshness({ cwd: dir }).status).toBe('pass')

    // Model modified after snapshot -> warn
    const future = new Date(Date.now() + 60_000)
    utimesSync(userModel, future, future)
    const stale = checkModelSnapshotFreshness({ cwd: dir })
    expect(stale.status).toBe('warn')
    expect(stale.message).toContain('User.ts')
    expect(stale.message).toContain('generate:migrations')
  })

  it('5. checks disk space via statfs with 90% warn and 98% fail thresholds', async () => {
    const ok = await checkDiskSpace({
      getStatfs: () => ({ blocks: 1000, bavail: 400, bsize: 4096 }), // 60% used
    })
    expect(ok.status).toBe('pass')

    const warn = await checkDiskSpace({
      getStatfs: () => ({ blocks: 1000, bavail: 80, bsize: 4096 }), // 92% used
    })
    expect(warn.status).toBe('warn')

    const fail = await checkDiskSpace({
      getStatfs: () => ({ blocks: 1000, bavail: 10, bsize: 4096 }), // 99% used
    })
    expect(fail.status).toBe('fail')

    // Real statfs smoke test
    const live = await checkDiskSpace({ path: process.cwd(), warnPercent: 100, failPercent: 101 })
    expect(live.status).toBe('pass')
  })

  it('6. validates config via validateConfig() and flags invalid drivers', async () => {
    const valid = await checkConfigValidity({
      config: { database: { default: 'sqlite' }, cache: { driver: 'memory' } },
    })
    expect(valid.status).toBe('pass')

    const invalid = await checkConfigValidity({
      config: { database: { default: 'nonexistent-db-driver' }, cache: { driver: 'bogus-cache' } },
    })
    expect(invalid.status).toBe('fail')
    expect(invalid.message).toContain('database.default')
    expect(invalid.message).toContain('cache.driver')
  })
})

describe('buddy env:diff', () => {
  it('reports missing, extra, empty, and matching keys while never outputting secret values', () => {
    const dir = makeTempDir('stacks-env-diff-')
    writeFileSync(join(dir, '.env.example'), [
      'APP_NAME=Stacks',
      'APP_KEY=',
      'DB_CONNECTION=sqlite',
      'STRIPE_SECRET=',
    ].join('\n'))
    writeFileSync(join(dir, '.env'), [
      'APP_NAME=ProductionApp',
      'APP_KEY=',
      'DB_CONNECTION=postgres',
      'CUSTOM_TOKEN=very-sensitive-token-12345',
    ].join('\n'))

    const diff = diffEnvFiles({ cwd: dir })
    expect(diff.missing).toEqual(['STRIPE_SECRET'])
    expect(diff.extra).toEqual(['CUSTOM_TOKEN'])
    expect(diff.empty).toEqual(['APP_KEY'])
    expect(diff.matching).toEqual(['APP_NAME', 'DB_CONNECTION'])
    expect(diff.inSync).toBe(false)

    const report = formatEnvDiffReport(diff)
    expect(report).toContain('STRIPE_SECRET')
    expect(report).toContain('CUSTOM_TOKEN')
    expect(report).toContain('APP_KEY')
    expect(report).not.toContain('very-sensitive-token-12345')
    expect(report).not.toContain('ProductionApp')
  })
})

describe('buddy bench HTTP load & latency runner', () => {
  it('computes RPS, status breakdown, errors, percentiles, and throughput with injectable fetch', async () => {
    let seq = 0
    const receivedHeaders: Array<Record<string, string>> = []

    const result = await runHttpBenchmark({
      url: 'http://localhost:3000/api/ping',
      requests: 12,
      concurrency: 4,
      method: 'POST',
      headers: parseHeaderList(['Authorization: Bearer secret-tok', 'X-Trace: 1']),
      timeoutMs: 2000,
      fetch: async (_input, init) => {
        receivedHeaders.push((init?.headers ?? {}) as Record<string, string>)
        const idx = ++seq
        if (idx === 10)
          return new Response('server error', { status: 500 })
        if (idx === 12)
          throw new Error('ECONNRESET')
        return new Response('0123456789', { status: 200 })
      },
    })

    expect(result.method).toBe('POST')
    expect(result.completed).toBe(12)
    expect(result.succeeded).toBe(10)
    expect(result.errors).toBe(2)
    expect(result.statusCodes).toEqual({ '200': 10, '500': 1 })
    expect(result.errorSamples).toEqual(['ECONNRESET'])
    expect(result.totalBytes).toBe(10 * 10 + 12) // 10 x "0123456789" + "server error"
    expect(result.rps).toBeGreaterThan(0)
    expect(result.bytesPerSec).toBeGreaterThan(0)
    expect(result.latency.minMs).toBeLessThanOrEqual(result.latency.p50Ms)
    expect(result.latency.p50Ms).toBeLessThanOrEqual(result.latency.p95Ms)
    expect(result.latency.p95Ms).toBeLessThanOrEqual(result.latency.p99Ms)
    expect(result.latency.p99Ms).toBeLessThanOrEqual(result.latency.maxMs)
    expect(receivedHeaders[0]).toEqual({ Authorization: 'Bearer secret-tok', 'X-Trace': '1' })

    const summary = formatBenchmarkSummary(result)
    expect(summary).toContain('POST http://localhost:3000/api/ping')
    expect(summary).toContain('200:10')
    expect(summary).toContain('500:1')
  })

  it('computes nearest-rank percentiles and rejects invalid URLs', async () => {
    expect(computePercentile([10, 20, 30, 40, 50], 50)).toBe(30)
    expect(computePercentile([10, 20, 30, 40, 50], 95)).toBe(50)
    expect(computePercentile([], 95)).toBe(0)
    await expect(runHttpBenchmark({ url: 'not-a-url' })).rejects.toThrow('Invalid URL')
    await expect(runHttpBenchmark({ url: 'ftp://example.com/file' })).rejects.toThrow('Unsupported protocol')
  })
})

describe('buddy generate:docker & container templates', () => {
  it('renders production Dockerfile, docker-compose.yml, fly.toml, and railway.toml', () => {
    const dockerfile = renderDockerfile({ port: 3000 })
    expect(dockerfile).toContain('FROM oven/bun:')
    expect(dockerfile).toContain('AS deps')
    expect(dockerfile).toContain('AS builder')
    expect(dockerfile).toContain('AS runner')
    expect(dockerfile).toContain('HEALTHCHECK')
    expect(dockerfile).toContain('/up')

    const compose = renderDockerCompose({ appName: 'Acme Web', includePostgres: true, includeRedis: true })
    expect(compose).toContain('postgres:16-alpine')
    expect(compose).toContain('redis:7-alpine')
    expect(compose).toContain('/up')

    const fly = renderFlyToml({ appName: 'Acme Web', region: 'sjc' })
    expect(fly).toContain('app = "acme-web"')
    expect(fly).toContain('primary_region = "sjc"')
    expect(fly).toContain('path = "/up"')

    const railway = renderRailwayToml()
    expect(railway).toContain('builder = "DOCKERFILE"')
    expect(railway).toContain('healthcheckPath = "/up"')
  })

  it('writes selected targets, skips existing files unless --force, and supports --output', () => {
    const dir = makeTempDir('stacks-docker-gen-')

    const first = generateContainerFiles({ cwd: dir, target: 'all' })
    expect(first.written).toHaveLength(4)
    expect(first.skipped).toHaveLength(0)
    expect(existsSync(join(dir, 'Dockerfile'))).toBe(true)
    expect(existsSync(join(dir, 'docker-compose.yml'))).toBe(true)
    expect(existsSync(join(dir, 'fly.toml'))).toBe(true)
    expect(existsSync(join(dir, 'railway.toml'))).toBe(true)

    // Without force, existing files are skipped
    writeFileSync(join(dir, 'Dockerfile'), '# custom dockerfile\n')
    const second = generateContainerFiles({ cwd: dir, target: 'docker', force: false })
    expect(second.written).toHaveLength(0)
    expect(second.skipped).toHaveLength(1)
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toBe('# custom dockerfile\n')

    // With force, existing files are overwritten
    const third = generateContainerFiles({ cwd: dir, target: 'docker', force: true })
    expect(third.written).toHaveLength(1)
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toContain('FROM oven/bun:')
  })
})

describe('Multi-host SSH fleet & health-gated auto-rollback', () => {
  it('resolves ALL hosts grouped by role (app, web, worker, cron)', () => {
    const fleet = resolveSshFleetTargets({
      hosts: [
        { host: 'app-1.example.com', user: 'deploy', role: 'app' },
        { host: 'app-2.example.com', user: 'deploy', role: 'app' },
        { host: 'web-1.example.com', user: 'deploy', role: 'web' },
        { host: 'worker-1.example.com', user: 'deploy', role: 'worker' },
        { host: 'cron-1.example.com', user: 'deploy', role: 'cron' },
      ],
    })

    expect(fleet.all).toHaveLength(5)
    expect(fleet.byRole.app.map(t => t.host)).toEqual(['app-1.example.com', 'app-2.example.com'])
    expect(fleet.byRole.web.map(t => t.host)).toEqual(['web-1.example.com'])
    expect(fleet.byRole.worker.map(t => t.host)).toEqual(['worker-1.example.com'])
    expect(fleet.byRole.cron.map(t => t.host)).toEqual(['cron-1.example.com'])
  })

  it('plans rolling deploy batches with app/web before worker/cron and health check URLs', () => {
    const fleet = resolveSshFleetTargets({
      ssh: {
        hosts: [
          { host: 'worker-1.internal', role: 'worker' },
          { host: 'app-1.internal', role: 'app' },
          { host: 'app-2.internal', role: 'app' },
          { host: 'web-1.internal', role: 'web' },
          { host: 'cron-1.internal', role: 'cron' },
        ],
      },
    })

    const plan = planFleetRollingDeploy(fleet, {
      maxConcurrency: 2,
      healthCheckUrl: target => `https://${target.host}/up`,
    })

    expect(plan.totalTargets).toBe(5)
    expect(plan.maxConcurrency).toBe(2)
    expect(plan.batches).toHaveLength(3)
    expect(plan.batches[0]!.roleGroup).toBe('web-app')
    expect(plan.batches[0]!.targets.map(t => t.host)).toEqual(['app-1.internal', 'app-2.internal'])
    expect(plan.batches[0]!.targets[0]!.healthCheckUrl).toBe('https://app-1.internal/up')
    expect(plan.batches[1]!.roleGroup).toBe('web-app')
    expect(plan.batches[1]!.targets.map(t => t.host)).toEqual(['web-1.internal'])
    expect(plan.batches[2]!.roleGroup).toBe('background')
    expect(plan.batches[2]!.targets.map(t => t.host)).toEqual(['worker-1.internal', 'cron-1.internal'])
  })

  it('automatically triggers rollback when post-cutover health checks fail', async () => {
    const sleepCalls: number[] = []
    let rollbackReason = ''

    const failed = await verifyCutoverHealthWithRollback({
      retries: 3,
      intervalMs: 50,
      sleep: async (ms) => { sleepCalls.push(ms) },
      checkHealth: async attempt => ({ ok: false, status: 503, message: `down #${attempt}` }),
      rollback: async (reason) => { rollbackReason = reason },
    })

    expect(failed.healthy).toBe(false)
    expect(failed.rolledBack).toBe(true)
    expect(failed.attempts).toBe(3)
    expect(rollbackReason).toContain('HTTP 503')
    expect(sleepCalls).toEqual([50, 50])

    // Passes on retry #2 without calling rollback
    let rollbackCalled = false
    const recovered = await verifyCutoverHealthWithRollback({
      retries: 3,
      intervalMs: 10,
      sleep: async () => {},
      checkHealth: async attempt => attempt >= 2,
      rollback: async () => { rollbackCalled = true },
    })
    expect(recovered).toEqual({ healthy: true, rolledBack: false, attempts: 2 })
    expect(rollbackCalled).toBe(false)
  })
})

describe('Dashboard Filament/Nova parity helpers & STX components', () => {
  it('exports formula-injection-safe RFC 4180 CSV and projected NDJSON', () => {
    expect(escapeCsvCell('=CMD("calc")')).toBe(`'=CMD(""calc"")`.startsWith('"') ? '' : `"'=CMD(""calc"")"`)
    expect(escapeCsvCell('+1+1')).toBe(`'+1+1`)
    expect(escapeCsvCell('-cmd|x')).toBe(`'-cmd|x`)
    expect(escapeCsvCell('@SUM(A1:A2)')).toBe(`'@SUM(A1:A2)`)
    // Plain negative numbers remain unprefixed numeric values
    expect(escapeCsvCell('-42.50')).toBe('-42.50')

    const rows = [
      { id: 1, name: 'Alice, "Admin"', note: '=1+1', password: 'leaked' },
      { id: 2, name: 'Bob', note: 'hello\nworld', password: 'leaked2' },
    ]
    const csv = serializeRowsToCsv(['id', 'name', 'note'], rows)
    expect(csv).toBe('id,name,note\r\n1,"Alice, ""Admin""",\'=1+1\r\n2,Bob,"hello\nworld"\r\n')
    expect(csv).not.toContain('leaked')

    const ndjson = serializeRowsToNdjson(['id', 'name'], rows)
    const parsed = ndjson.trim().split('\n').map(line => JSON.parse(line))
    expect(parsed).toEqual([
      { id: 1, name: 'Alice, "Admin"' },
      { id: 2, name: 'Bob' },
    ])
  })

  it('normalizes, filters, paginates, and summarizes model & auth audit trails', () => {
    const modelEntry = normalizeModelAuditRow({
      id: 10,
      auditable_type: 'User',
      auditable_id: 42,
      event: 'updated',
      old_values: '{"role":"member"}',
      new_values: '{"role":"admin"}',
      user_id: 1,
      created_at: '2026-12-04T10:00:00.000Z',
      chain_seq: 1,
      chain_hash: 'abc123',
    })
    const authEntry = normalizeAuthAuditRow({
      id: 7,
      session_id: 'sess-1',
      actor_id: 1,
      subject_id: 42,
      event: 'impersonation.started',
      occurred_at: Date.parse('2026-12-04T11:00:00.000Z'),
      details: '{"reason":"Investigating billing ticket #99"}',
      chain_seq: 1,
      chain_hash: 'def456',
    })

    const all = filterAndPaginateAuditEntries([modelEntry, authEntry], { page: 1, perPage: 10 })
    expect(all.total).toBe(2)
    expect(all.entries[0]!.source).toBe('auth') // newest first
    expect(all.models).toEqual(['AuthPrivileged', 'User'])
    expect(all.events).toEqual(['impersonation.started', 'updated'])

    const filtered = filterAndPaginateAuditEntries([modelEntry, authEntry], { source: 'auth', q: 'billing' })
    expect(filtered.total).toBe(1)
    expect(filtered.entries[0]!.event).toBe('impersonation.started')

    const summary = summarizeAuditChainReports([
      { chain: 'model_audits', status: 'ok', checked: 5, head: { seq: 5, hash: 'h1' }, outside: 0 },
      { chain: 'auth_privileged_audits', status: 'broken', checked: 2, head: { seq: 2, hash: 'h2' }, outside: 1 },
    ])
    expect(summary.healthy).toBe(false)
    expect(summary.chains[0]!.broken).toBe(false)
    expect(summary.chains[1]!.broken).toBe(true)
  })

  it('dashboard STX components include required Filament/Nova parity controls and obey STX script rules', () => {
    const dashboardComponentsDir = resolve(import.meta.dir, '../../../defaults/resources/components/Dashboard')
    const files = {
      records: readFileSync(join(dashboardComponentsDir, 'Models/ModelRecordsDashboard.stx'), 'utf8'),
      search: readFileSync(join(dashboardComponentsDir, 'GlobalSearch.stx'), 'utf8'),
      audit: readFileSync(join(dashboardComponentsDir, 'Operations/AuditDashboard.stx'), 'utf8'),
      banner: readFileSync(join(dashboardComponentsDir, 'ImpersonationBanner.stx'), 'utf8'),
      layout: readFileSync(join(dashboardComponentsDir, 'DashboardLayout.stx'), 'utf8'),
    }

    expect(files.records).toContain('Export CSV')
    expect(files.records).toContain('Export NDJSON')
    expect(files.search).toContain('Jump to Page')
    expect(files.search).toContain('Quick Actions')
    expect(files.search).toContain('/docs/api')
    expect(files.audit).toContain('Application Audit Trail')
    expect(files.audit).toContain('/api/dashboard/operations/audit/application')
    expect(files.banner).toContain('End Impersonation')
    expect(files.banner).toContain('/api/auth/impersonation/stop')
    expect(files.layout).toContain('<ImpersonationBanner')

    for (const [name, content] of Object.entries(files)) {
      for (const [, client] of content.matchAll(/<script client>([\s\S]*?)<\/script>/g))
        validateClientScript(client!, name + '.stx', true)
      const scriptBlocks = [...content.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]!)
      for (const script of scriptBlocks) {
        expect(script, `${name} must not use var in <script>`).not.toMatch(/\bvar\s+/)
        expect(script, `${name} must not use document.* in <script>`).not.toContain('document.')
        expect(script, `${name} must not use window.* in <script>`).not.toContain('window.')
      }
    }
  })
})

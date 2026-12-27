import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeatureFlagManager } from '@stacksjs/feature-flags'
import { buildBackupManifest, writeBackupManifest } from '../src/backup-manifest'
import { runCachePrune } from '../src/commands/cache'
import { executeFleetRollingDeploy, planFleetRollingDeploy, resolveSshFleetTargets } from '../src/commands/deploy-ssh-target'
import { runFeatureKill, runFeatureUnkill } from '../src/commands/feature-flags'
import { runQueueBatchCancel, runQueueBatches } from '../src/commands/queue'
import { formatYamlScalar, optimizePantryDeps } from '../src/commands/setup'
import { renderDockerfile } from '../src/container-templates'
import {
  downloadOffsiteBackup,
  listOffsiteBackups,
  parseBackupDestination,
  parseOffsiteBackupSource,
  pruneOffsiteBackups,
  type OffsiteDiskLike,
  UnusableOffsiteBackupError,
} from '../src/database-backup'
import { getCommandNames } from '../src/lazy-commands'
import { handleProductionLiveness } from '../src/production-server'
import { rewriteCoreCommandPaths } from '../src/unvendor-rewrite'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Simple in-memory streaming disk implementing OffsiteDiskLike for tests. */
function createMemoryOffsiteDisk(): OffsiteDiskLike & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>()

  return {
    store,
    async *list(prefix: string) {
      const normalized = prefix.replace(/^\/+|\/+$/g, '')
      const prefixSlash = normalized ? `${normalized}/` : ''
      for (const [key, bytes] of store.entries()) {
        if (prefixSlash && !key.startsWith(prefixSlash))
          continue
        yield { path: key, type: 'file', size: bytes.byteLength }
      }
    },
    async getStream(path: string) {
      const bytes = store.get(path)
      if (!bytes)
        throw new Error(`Not found: ${path}`)
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      })
    },
    async fileExists(path: string) {
      return store.has(path)
    },
    async deleteFile(path: string) {
      store.delete(path)
    },
  }
}

describe('production-server liveness & CSRF handoff', () => {
  it('handles GET /up and HEAD /up with fast 200 JSON response', async () => {
    const getRes = handleProductionLiveness(new Request('http://127.0.0.1:3000/up'))
    expect(getRes).not.toBeNull()
    expect(getRes!.status).toBe(200)
    expect(await getRes!.json()).toEqual({ ok: true, status: 'up' })

    const headRes = handleProductionLiveness(new Request('http://127.0.0.1:3000/up', { method: 'HEAD' }))
    expect(headRes).not.toBeNull()
    expect(headRes!.status).toBe(200)

    expect(handleProductionLiveness(new Request('http://127.0.0.1:3000/up', { method: 'POST' }))).toBeNull()
    expect(handleProductionLiveness(new Request('http://127.0.0.1:3000/other'))).toBeNull()
  })

  it('passes _stxContext?.csrf as the 3rd minted arg to seedCsrfCookieIfMissing after document cache headers', () => {
    const src = readFileSync(join(import.meta.dir, '../src/production-server.ts'), 'utf-8')
    expect(src).toContain('._stxContext?.csrf')
    expect(src).toContain('seedCsrfCookieIfMissing(req, finished ?? response, minted)')
    expect(src.indexOf('applyDocumentCacheControl(req,')).toBeLessThan(src.indexOf('seedCsrfCookieIfMissing(req,'))
  })
})

describe('container deploys, Dockerfiles & unvendor-rewrite', () => {
  it('fixes storage/framework/Dockerfile, cloud/Dockerfile, and renderDockerfile()', () => {
    const fwDockerfile = readFileSync(join(import.meta.dir, '../../../Dockerfile'), 'utf-8')
    expect(fwDockerfile).toContain('CMD ["./buddy", "serve"]')
    expect(fwDockerfile).not.toContain('storage/framework/core/buddy/src/cli.ts')

    const cloudDockerfile = readFileSync(join(import.meta.dir, '../../../../../cloud/Dockerfile'), 'utf-8')
    const releaseSection = cloudDockerfile.slice(cloudDockerfile.indexOf('AS release'))
    expect(releaseSection).toContain('ENV APP_ENV=production')
    expect(releaseSection).toContain('ENV NODE_ENV=production')

    const rendered = renderDockerfile({ port: 3000 })
    expect(rendered).toContain('COPY --from=builder --chown=bun:bun /app/buddy ./buddy')
    expect(rendered).toContain('COPY --from=builder --chown=bun:bun /app/bunfig.toml ./bunfig.toml')
    expect(rendered).toContain('CMD ["./buddy", "serve"]')
  })

  it('rewrites storage/framework/Dockerfile during unvendor', async () => {
    const dir = makeTempDir('stacks-unvendor-docker-')
    mkdirSync(join(dir, 'storage', 'framework'), { recursive: true })
    const dfPath = join(dir, 'storage', 'framework', 'Dockerfile')
    writeFileSync(dfPath, 'CMD ["bun","storage/framework/core/buddy/src/cli.ts","serve"]\n', 'utf-8')

    const touched = await rewriteCoreCommandPaths(dir)
    expect(touched).toContain('storage/framework/Dockerfile')
    expect(readFileSync(dfPath, 'utf-8')).toContain('CMD ["./buddy","serve"]')
  })
})

describe('multi-host SSH fleet rolling deploy & auto-rollback', () => {
  it('executes web-app batches before background batches and verifies health on serving hosts', async () => {
    const fleet = resolveSshFleetTargets({
      ssh: {
        hosts: [
          { host: 'worker-1.internal', role: 'worker', user: 'deploy' },
          { host: 'app-1.internal', role: 'app', user: 'deploy' },
          { host: 'web-1.internal', role: 'web', user: 'deploy' },
          { host: 'cron-1.internal', role: 'cron', user: 'deploy' },
        ],
      },
    }, {})

    const plan = planFleetRollingDeploy(fleet, { maxConcurrency: 1 })
    const order: string[] = []
    const healthChecked: string[] = []

    const result = await executeFleetRollingDeploy(plan, {
      retries: 2,
      intervalMs: 0,
      deployTarget: async (target) => {
        order.push(`${target.role}:${target.host}`)
      },
      checkHealth: async (target) => {
        healthChecked.push(target.host)
        return { ok: true, status: 200 }
      },
    })

    expect(result.completedBatches).toBe(4)
    expect(order).toEqual([
      'app:app-1.internal',
      'web:web-1.internal',
      'worker:worker-1.internal',
      'cron:cron-1.internal',
    ])
    // Health checks run for web/app hosts only
    expect(healthChecked).toEqual(['app-1.internal', 'web-1.internal'])
  })

  it('triggers rollback and halts remaining batches when a post-cutover health check fails', async () => {
    const fleet = resolveSshFleetTargets({
      ssh: {
        hosts: [
          { host: 'app-1.internal', role: 'app', user: 'deploy' },
          { host: 'app-2.internal', role: 'app', user: 'deploy' },
          { host: 'worker-1.internal', role: 'worker', user: 'deploy' },
        ],
      },
    }, {})

    const plan = planFleetRollingDeploy(fleet, { maxConcurrency: 1 })
    const deployed: string[] = []
    const rolledBack: Array<{ host: string, reason: string }> = []

    await expect(
      executeFleetRollingDeploy(plan, {
        retries: 2,
        intervalMs: 0,
        deployTarget: async (target) => {
          deployed.push(target.host)
        },
        checkHealth: async () => ({ ok: false, status: 503, message: 'Service Unavailable' }),
        rollbackTarget: async (target, reason) => {
          rolledBack.push({ host: target.host, reason })
        },
      }),
    ).rejects.toThrow('automatic rollback completed')

    // Halted after first failed batch: app-2 and worker-1 were never deployed
    expect(deployed).toEqual(['app-1.internal'])
    expect(rolledBack).toHaveLength(1)
    expect(rolledBack[0]!.host).toBe('app-1.internal')
    expect(rolledBack[0]!.reason).toContain('503')
  })
})

describe('Round 5 CLI commands (cache:prune, feature:kill/unkill, queue:batches/batch-cancel, migrate)', () => {
  it('registers all Round 5 CLI commands in lazy-commands', () => {
    const names = getCommandNames()
    expect(names).toContain('cache:prune')
    expect(names).toContain('feature:kill')
    expect(names).toContain('feature:unkill')
    expect(names).toContain('queue:batches')
    expect(names).toContain('queue:batch-cancel')
  })

  it('prunes expired cache entries via prune() or pruneExpired()', async () => {
    const withPrune = await runCachePrune({
      store: 'sqlite',
      target: { clear: async () => {}, prune: async () => 7 },
    })
    expect(withPrune).toEqual({ pruned: 7, supported: true, store: 'sqlite' })

    const withPruneExpired = await runCachePrune({
      store: 'database',
      target: { clear: async () => {}, pruneExpired: async () => 3 },
    })
    expect(withPruneExpired).toEqual({ pruned: 3, supported: true, store: 'database' })

    const unsupported = await runCachePrune({
      store: 'memory',
      target: { clear: async () => {} },
    })
    expect(unsupported).toEqual({ pruned: 0, supported: false, store: 'memory' })
  })

  it('kills and unkills feature flags via Feature.forceOff / Feature.clearOverride', async () => {
    const manager = new FeatureFlagManager()
    manager.define('checkout-v2', () => true)
    expect(await manager.active('checkout-v2')).toBe(true)

    const killed = await runFeatureKill('checkout-v2', { target: manager })
    expect(killed.killed).toBe(true)
    expect(killed.override).toBe(false)
    expect(await manager.active('checkout-v2')).toBe(false)

    const unkilled = await runFeatureUnkill('checkout-v2', { target: manager })
    expect(unkilled.killed).toBe(false)
    expect(unkilled.override).toBeUndefined()
    expect(await manager.active('checkout-v2')).toBe(true)
  })

  it('lists and cancels job batches cleanly', async () => {
    let cancelledId: string | null = null
    const records = [
      {
        id: 'batch-1',
        name: 'Import CSV',
        total_jobs: 10,
        pending_jobs: 4,
        failed_jobs: 0,
        cancelled_at: null,
        created_at: '2026-12-01T00:00:00Z',
        finished_at: null,
      },
      {
        id: 'batch-2',
        name: 'Send Digests',
        total_jobs: 5,
        pending_jobs: 0,
        failed_jobs: 0,
        cancelled_at: null,
        created_at: '2026-12-01T01:00:00Z',
        finished_at: '2026-12-01T01:05:00Z',
      },
    ]

    const batchApi = {
      all: async () => records.map(r => ({
        id: r.id,
        fresh: async () => r,
        cancel: async () => { cancelledId = r.id; r.cancelled_at = '2026-12-01T02:00:00Z' },
      })),
      find: async (id: string) => {
        const found = records.find(r => r.id === id)
        if (!found) return null
        return {
          id: found.id,
          fresh: async () => found,
          cancel: async () => { cancelledId = found.id; found.cancelled_at = '2026-12-01T02:00:00Z' },
        }
      },
    }

    const all = await runQueueBatches({ batchApi })
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({ id: 'batch-1', status: 'processing', completedJobs: 6, progress: 60 })
    expect(all[1]).toMatchObject({ id: 'batch-2', status: 'completed', progress: 100 })

    const onlyCompleted = await runQueueBatches({ status: 'completed', batchApi })
    expect(onlyCompleted.map(b => b.id)).toEqual(['batch-2'])

    const cancelled = await runQueueBatchCancel('batch-1', { batchApi })
    expect(cancelled).toEqual({ id: 'batch-1', found: true, cancelled: true, alreadyCancelled: false })
    expect(cancelledId).toBe('batch-1')

    const missing = await runQueueBatchCancel('does-not-exist', { batchApi })
    expect(missing).toEqual({ id: 'does-not-exist', found: false, cancelled: false, alreadyCancelled: false })
  })

  it('wires migrateFrameworkFeatureTables() into commands/migrate.ts', () => {
    const migrateSrc = readFileSync(join(import.meta.dir, '../src/commands/migrate.ts'), 'utf-8')
    expect(migrateSrc).toContain('migrateFrameworkFeatureTables')
  })
})

describe('offsite DB backup listing, streaming restore, manifest verification & pruning', () => {
  it('parses offsite source URIs for latest, explicit filenames, and bare prefixes', () => {
    expect(parseOffsiteBackupSource('s3://my-bucket/daily/latest')).toEqual({
      destination: { kind: 's3', target: 'my-bucket', prefix: 'daily' },
      fileName: 'latest',
    })
    expect(parseOffsiteBackupSource('disk://backups/daily/2026-08-13T09-00-00-000.sqlite.sqlite')).toEqual({
      destination: { kind: 'disk', target: 'backups', prefix: 'daily' },
      fileName: '2026-08-13T09-00-00-000.sqlite.sqlite',
    })
    expect(parseOffsiteBackupSource('disk://backups/daily')).toEqual({
      destination: { kind: 'disk', target: 'backups', prefix: 'daily' },
      fileName: 'latest',
    })
  })

  it('lists, downloads with manifest verification, rejects tampering, and prunes offsite backups', async () => {
    const disk = createMemoryOffsiteDisk()
    const stage = makeTempDir('stacks-offsite-stage-')

    // Create 3 tiny valid SQLite backup files + manifests
    const { Database } = await import('bun:sqlite')
    const names = [
      '2026-01-01T00-00-00-000.sqlite.sqlite',
      '2026-01-02T00-00-00-000.sqlite.sqlite',
      '2026-01-03T00-00-00-000.sqlite.sqlite',
    ]

    for (const [idx, name] of names.entries()) {
      const localDump = join(stage, name)
      const db = new Database(localDump)
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)')
      db.exec(`INSERT INTO items (label) VALUES ('row-${idx}')`)
      db.close()

      const manifest = await buildBackupManifest({
        dump: localDump,
        target: { engine: 'sqlite', database: localDump },
        createdAt: new Date(`2026-01-0${idx + 1}T00:00:00Z`),
      })
      const manifestFile = await writeBackupManifest(localDump, manifest)

      disk.store.set(`daily/${name}`, new Uint8Array(readFileSync(localDump)))
      disk.store.set(`daily/${name}.json`, new Uint8Array(readFileSync(manifestFile)))
    }
    // Unrelated nested receipt should not appear in listing
    disk.store.set('daily/receipts/2026-01-03.json', new Uint8Array(Buffer.from('{}')))

    const dest = parseBackupDestination('disk://backups/daily')
    const listed = await listOffsiteBackups(dest, { disk })
    expect(listed.map(e => e.name)).toEqual(names)

    // Download `latest` streams dump + verifies manifest SHA-256
    const downloaded = await downloadOffsiteBackup('disk://backups/daily/latest', { disk, requireManifest: true })
    try {
      expect(downloaded.name).toBe(names[2])
      expect(existsSync(downloaded.file)).toBe(true)
      expect(downloaded.manifest?.tables).toEqual({ items: 1 })
    }
    finally {
      downloaded.cleanup()
    }
    expect(existsSync(downloaded.file)).toBe(false)

    // Tampering with the offsite dump fails SHA-256 verification and cleans up
    const tamperedBytes = new Uint8Array(disk.store.get(`daily/${names[2]}`)!)
    tamperedBytes[0] = tamperedBytes[0]! ^ 0xFF
    disk.store.set(`daily/${names[2]}`, tamperedBytes)

    const unusable = await downloadOffsiteBackup('disk://backups/daily/latest', { disk, requireManifest: true }).catch(e => e)
    expect(unusable).toBeInstanceOf(UnusableOffsiteBackupError)
    expect(unusable.message).toContain('checksum mismatch')
    // It names the dump it chose, with its manifest, so the restore test can
    // record a failed receipt for it.
    expect(unusable.file).toBe(names[2])
    expect(unusable.manifest?.tables).toEqual({ items: 1 })

    // A truncated dump fails the size check the same way.
    disk.store.set(`daily/${names[2]}`, tamperedBytes.slice(0, 16))
    const truncated = await downloadOffsiteBackup('disk://backups/daily/latest', { disk, requireManifest: true }).catch(e => e)
    expect(truncated).toBeInstanceOf(UnusableOffsiteBackupError)
    expect(truncated.message).toContain('integrity check failed')

    // Pruning keeps newest `retain` dumps and removes older dumps + sibling manifests
    const pruned = await pruneOffsiteBackups(dest, 1, { disk })
    expect(pruned).toEqual([names[0], names[1]])
    expect(disk.store.has(`daily/${names[0]}`)).toBe(false)
    expect(disk.store.has(`daily/${names[0]}.json`)).toBe(false)
    expect(disk.store.has(`daily/${names[1]}`)).toBe(false)
    expect(disk.store.has(`daily/${names[2]}`)).toBe(true)
  })
})

describe('a staged offsite dump', () => {
  it('is removed when the command ends with process.exit, which skips its finally', async () => {
    const tempDir = makeTempDir('stacks-restore-exit-')
    const script = join(tempDir, 'restore.ts')
    writeFileSync(script, `
      import { downloadOffsiteBackup } from ${JSON.stringify(join(import.meta.dir, '../src/database-backup.ts'))}
      import { readdirSync } from 'node:fs'
      const disk = {
        async *list() {},
        fileExists: async () => false,
        getStream: async () => new Blob(['every row we have']).stream(),
      }
      await downloadOffsiteBackup('disk://backups/daily/2026-01-01T00-00-00-000.sqlite.sqlite', { disk: disk as never, tempDir: process.argv[2] })
      console.log(readdirSync(process.argv[2]!).filter(name => name.startsWith('stacks-restore-')).length)
      process.exit(0)
    `)
    const child = Bun.spawn([process.execPath, script, tempDir], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, stderr).toBe(0)
    expect(stdout.trim().split('\n').at(-1)).toBe('1')
    expect(readdirSync(tempDir).filter(name => name.startsWith('stacks-restore-'))).toEqual([])
  }, 30_000)
})

describe('setup.ts YAML quoting, --linker hoisted & make.ts umbrella command fixes', () => {
  it('quotes YAML-special scalars in formatYamlScalar & optimizePantryDeps while keeping simple versions clean', async () => {
    expect(formatYamlScalar('^1.4.0')).toBe('^1.4.0')
    expect(formatYamlScalar('>=16')).toBe('">=16"')
    expect(formatYamlScalar('bun run dev:api')).toBe('"bun run dev:api"')
    expect(formatYamlScalar('http://127.0.0.1:3000/up')).toBe('"http://127.0.0.1:3000/up"')
    expect(formatYamlScalar('true')).toBe('"true"')
    expect(formatYamlScalar(true)).toBe('true')
    expect(formatYamlScalar(3000)).toBe('3000')
    expect(formatYamlScalar('1.0\ninjected: true')).toBe('"1.0\\ninjected: true"')

    const dir = makeTempDir('stacks-yaml-quote-')
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(
      join(dir, 'config', 'deps.ts'),
      `export const config = {
  dependencies: {
    bun: '^1.4.4',
    postgres: '>=16.0',
  },
  services: {
    define: {
      api: {
        command: 'bun run dev:api',
        port: 3008,
        health: 'http://127.0.0.1:3008/up',
      },
    },
  },
}
`,
      'utf-8',
    )

    expect(await optimizePantryDeps(dir)).toBe(true)
    const yaml = readFileSync(join(dir, 'deps.yaml'), 'utf-8')
    expect(yaml).toContain('bun: ^1.4.4')
    expect(yaml).toContain('postgres: ">=16.0"')
    expect(yaml).toContain('command: "bun run dev:api"')
    expect(yaml).toContain('port: 3008')
    expect(yaml).toContain('health: "http://127.0.0.1:3008/up"')
  })

  it('passes --linker hoisted in setup.ts and handles missing name / clean return in commands/make.ts', () => {
    const setupSrc = readFileSync(join(import.meta.dir, '../src/commands/setup.ts'), 'utf-8')
    expect(setupSrc).toContain("[bin, 'install', '--linker', 'hoisted']")

    const makeSrc = readFileSync(join(import.meta.dir, '../src/commands/make.ts'), 'utf-8')
    expect(makeSrc).toContain('a name is required')
    expect(makeSrc).toContain('reportScaffold')
    expect(makeSrc).not.toContain('options.name = buddy.args[1] ?? make')
  })
})

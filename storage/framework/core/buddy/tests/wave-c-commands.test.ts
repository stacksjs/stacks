import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryCache } from '@stacksjs/cache'
import { cli } from '@stacksjs/cli'
import { clearConfigCache, hasConfigCache, readConfigCache, writeConfigCache } from '@stacksjs/config'
import { dumpDatabaseSchema, loadSchemaDump } from '@stacksjs/database'
import { clearQueueRestartSignal, getQueueRestartTimestamp, signalQueueRestart } from '@stacksjs/queue'
import { createStacksRouter } from '@stacksjs/router'
import { clearScheduleInterrupt, getScheduleInterruptTimestamp, signalScheduleInterrupt } from '@stacksjs/scheduler'
import { runCacheClear, runCacheForget } from '../src/commands/cache'
import { formatConfigDisplay, redactConfigSecrets, resolveConfigForShow } from '../src/commands/config-cli'
import { formatEventList, inspectAppEvents } from '../src/commands/events'
import { runGenerateRoutes } from '../src/commands/generate'
import { commandInventoryEntry } from '../src/commands/list'
import { runOptimize, runOptimizeClear } from '../src/commands/optimize'
import { createStorageLink } from '../src/commands/storage-backup'
import { listStubs, publishStubs, STUB_NAMES } from '../src/commands/stubs'
import { isTelemetryEnabled, setTelemetryEnabled, telemetry } from '../src/commands/telemetry'
import { getCommandNames, getCommandsToLoad, loadCommand } from '../src/lazy-commands'
import {
  scaffoldCast,
  scaffoldChannel,
  scaffoldController,
  scaffoldEnum,
  scaffoldEvent,
  scaffoldException,
  scaffoldListener,
  scaffoldObserver,
  scaffoldRule,
  scaffoldSeeder,
  scaffoldTest,
  scaffoldValidator,
} from '../src/make-scaffolds'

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

describe('Wave C lazy command registry wiring', () => {
  const waveCCommands = [
    'optimize',
    'optimize:clear',
    'config:cache',
    'config:clear',
    'config:show',
    'cache:clear',
    'cache:forget',
    'migrate:rollback',
    'migrate:refresh',
    'migrate:reset',
    'db:wipe',
    'schema:dump',
    'event:list',
    'queue:restart',
    'queue:prune-batches',
    'schedule:interrupt',
    'generate:routes',
    'storage:link',
    'stub:publish',
    'telemetry:status',
    'make:event',
    'make:listener',
    'make:seeder',
    'make:test',
    'make:controller',
    'make:observer',
    'make:rule',
    'make:validator',
    'make:channel',
    'make:exception',
    'make:enum',
    'make:cast',
  ]

  it('registers every Wave C command in lazy-commands', () => {
    const names = new Set(getCommandNames())
    for (const cmd of waveCCommands) {
      expect(names.has(cmd), `missing command "${cmd}" in lazy-commands`).toBe(true)
      expect(getCommandsToLoad([cmd])).toEqual([cmd])
    }
  })

  it('loads every Wave C command registrar cleanly onto a CLI instance', async () => {
    const buddy = cli('buddy')
    for (const cmd of waveCCommands) {
      const loaded = await loadCommand(cmd, buddy, true)
      expect(loaded, `failed to load ${cmd}`).toBe(true)
    }

    const registered = new Set(buddy.commands.map(c => commandInventoryEntry(c).name))
    for (const cmd of waveCCommands) {
      expect(registered.has(cmd), `command "${cmd}" not registered on CLI`).toBe(true)
    }
  })

  it('registers --class option on buddy seed', async () => {
    const buddy = cli('buddy')
    await loadCommand('seed', buddy, true)
    const seedCmd = buddy.commands.find(c => commandInventoryEntry(c).name === 'seed')
    expect(seedCmd).toBeDefined()
    const optionFlags = commandInventoryEntry(seedCmd!).options.flatMap(o => o.flags)
    expect(optionFlags).toContain('class')
    expect(optionFlags).toContain('only-seeders')
  })
})

describe('optimize and optimize:clear', () => {
  it('writes config + route caches and clears config, route, and view caches', async () => {
    const dir = makeTempDir('stacks-optimize-')
    const configPath = join(dir, 'cache/config.json')
    const routePath = join(dir, 'cache/routes.json')
    const viewCacheDir = join(dir, 'stx')

    mkdirSync(viewCacheDir, { recursive: true })
    writeFileSync(join(viewCacheDir, 'home.compiled.js'), 'export default () => "hi"\n')

    const router = createStacksRouter()
    router.get('/health', 'Actions/HealthAction').name('health.check')
    router.post('/orders', 'Actions/OrderStoreAction').name('orders.store')

    const opt = await runOptimize({
      configPath,
      routePath,
      configSnapshot: { app: { name: 'WaveCTest', env: 'production' } },
      router,
    })

    expect(opt.config.cached).toBe(true)
    expect(opt.config.sections).toBe(1)
    expect(existsSync(configPath)).toBe(true)
    expect(opt.routes.cached).toBe(true)
    expect(opt.routes.routeCount).toBe(2)
    expect(existsSync(routePath)).toBe(true)

    const cleared = await runOptimizeClear({ configPath, routePath, viewCacheDir })
    expect(cleared.config).toBe(true)
    expect(cleared.routes).toBe(true)
    expect(cleared.views.cleared).toBe(true)
    expect(cleared.views.entriesRemoved).toBe(1)
    expect(existsSync(configPath)).toBe(false)
    expect(existsSync(routePath)).toBe(false)

    // Second clear is idempotent
    const clearedAgain = await runOptimizeClear({ configPath, routePath, viewCacheDir })
    expect(clearedAgain.config).toBe(false)
    expect(clearedAgain.routes).toBe(false)
    expect(clearedAgain.views.cleared).toBe(false)
  })
})

describe('config:cache, config:clear, and config:show', () => {
  it('redacts secret keys recursively while preserving safe structural keys', () => {
    const input = {
      app: {
        name: 'Stacks',
        key: 'base64:super-secret-app-key',
        debug: false,
      },
      database: {
        primaryKey: 'id',
        maxKeys: 1000,
        password: 'db-password-123',
        dsn: 'postgres://user:pass@localhost/db',
      },
      services: {
        stripe: {
          apiKey: 'sk_live_123456',
          webhookSecret: 'whsec_secret',
          publicKey: 'pk_live_visible',
        },
        github: {
          accessToken: 'ghp_secret',
          clientSecret: 'client_secret_value',
        },
      },
    }

    const redacted = redactConfigSecrets(input) as typeof input
    expect(redacted.app.name).toBe('Stacks')
    expect(redacted.app.key).toBe('[REDACTED]')
    expect(redacted.database.primaryKey).toBe('id')
    expect(redacted.database.maxKeys).toBe(1000)
    expect(redacted.database.password).toBe('[REDACTED]')
    expect(redacted.database.dsn).toBe('[REDACTED]')
    expect(redacted.services.stripe.apiKey).toBe('[REDACTED]')
    expect(redacted.services.stripe.webhookSecret).toBe('[REDACTED]')
    expect(redacted.services.stripe.publicKey).toBe('pk_live_visible')
    expect(redacted.services.github.accessToken).toBe('[REDACTED]')
    expect(redacted.services.github.clientSecret).toBe('[REDACTED]')
  })

  it('caches, reads dot-path sections with redaction, and clears config cache', async () => {
    const dir = makeTempDir('stacks-config-cli-')
    const cachePath = join(dir, 'config.json')

    expect(hasConfigCache(cachePath)).toBe(false)
    writeConfigCache({
      app: { name: 'DemoApp', key: 'secret-key-xyz' },
      database: { default: 'sqlite', password: 'top-secret' },
    }, cachePath)

    expect(hasConfigCache(cachePath)).toBe(true)
    expect(readConfigCache(cachePath)).toMatchObject({ app: { name: 'DemoApp' } })

    const full = await resolveConfigForShow(undefined, { cachePath })
    expect(full.source).toBe('cache')
    expect(full.found).toBe(true)
    expect((full.value as any).app.key).toBe('[REDACTED]')
    expect((full.value as any).database.password).toBe('[REDACTED]')

    const section = await resolveConfigForShow('app.name', { cachePath })
    expect(section.found).toBe(true)
    expect(section.value).toBe('DemoApp')

    const secretLeaf = await resolveConfigForShow('database.password', { cachePath })
    expect(secretLeaf.found).toBe(true)
    expect(secretLeaf.value).toBe('[REDACTED]')

    const missing = await resolveConfigForShow('nonexistent.section', { cachePath })
    expect(missing.found).toBe(false)

    const formatted = formatConfigDisplay(full)
    expect(formatted).toContain('DemoApp')
    expect(formatted).toContain('[REDACTED]')
    expect(formatted).not.toContain('top-secret')

    expect(clearConfigCache(cachePath)).toBe(true)
    expect(hasConfigCache(cachePath)).toBe(false)
  })
})

describe('cache:clear and cache:forget', () => {
  it('clears a cache store and forgets individual keys', async () => {
    const mem = createMemoryCache()
    await mem.set('alpha', 'one')
    await mem.set('beta', 'two')

    const forgotten = await runCacheForget('alpha', { target: mem, store: 'memory' })
    expect(forgotten).toEqual({ key: 'alpha', forgotten: true, store: 'memory' })
    expect(await mem.has('alpha')).toBe(false)
    expect(await mem.has('beta')).toBe(true)

    const missing = await runCacheForget('alpha', { target: mem, store: 'memory' })
    expect(missing.forgotten).toBe(false)

    const cleared = await runCacheClear({ target: mem, store: 'memory' })
    expect(cleared).toEqual({ cleared: true, store: 'memory' })
    expect(await mem.has('beta')).toBe(false)
  })

  it('rejects unknown named cache stores', async () => {
    await expect(runCacheClear({ store: 'nonexistent-driver' })).rejects.toThrow('Unknown cache store')
  })
})

describe('schema:dump round-trip', () => {
  it('dumps a SQLite database schema and loads it into a fresh database', async () => {
    const dir = makeTempDir('stacks-schema-dump-')
    const sourceDb = join(dir, 'source.sqlite')
    const targetDb = join(dir, 'target.sqlite')
    const dumpFile = join(dir, 'sqlite-schema.sql')

    const db = new Database(sourceDb)
    db.exec(`
      CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT NOT NULL UNIQUE, batch INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
      INSERT INTO migrations (migration, batch) VALUES ('001_create_widgets.sql', 1);
    `)
    db.close()

    const dumped = await dumpDatabaseSchema({ dialect: 'sqlite', databasePath: sourceDb, outputPath: dumpFile })
    expect(dumped.tableCount).toBe(2)
    expect(dumped.migrationCount).toBe(1)
    expect(existsSync(dumpFile)).toBe(true)

    const loaded = await loadSchemaDump(dumpFile, { dialect: 'sqlite', databasePath: targetDb })
    expect(loaded.statementsExecuted).toBeGreaterThanOrEqual(2)

    const restored = new Database(targetDb)
    const tables = restored.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>
    restored.close()
    expect(tables.map(t => t.name)).toEqual(['migrations', 'widgets'])
  })
})

describe('event:list discovery and formatting', () => {
  it('discovers listeners from app/Events.ts and app/Listeners/, shows shouldQueue badges, and filters by --event', async () => {
    const root = makeTempDir('stacks-events-list-')
    mkdirSync(join(root, 'app/Listeners'), { recursive: true })

    writeFileSync(join(root, 'app/Events.ts'), `
export default {
  'user:registered': ['SendWelcomeEmail'],
  'order:paid': ['SyncAnalytics'],
}
`)

    writeFileSync(join(root, 'app/Listeners/SendWelcomeEmail.ts'), `
export default {
  name: 'SendWelcomeEmail',
  listensTo: 'user:registered',
  shouldQueue: true,
  queue: 'emails',
  async handle() {},
}
`)

    writeFileSync(join(root, 'app/Listeners/AuditLogger.ts'), `
export default {
  name: 'AuditLogger',
  listensTo: ['order:paid', 'order:refunded'],
  shouldQueue: false,
  handle() {},
}
`)

    const all = await inspectAppEvents({ base: root })
    expect(all.length).toBe(4)

    const welcome = all.find(e => e.listener === 'SendWelcomeEmail')
    expect(welcome).toMatchObject({
      event: 'user:registered',
      shouldQueue: true,
      queue: 'emails',
      source: 'Events.ts + Listeners/',
    })

    const audit = all.filter(e => e.listener === 'AuditLogger')
    expect(audit.map(a => a.event)).toEqual(['order:paid', 'order:refunded'])
    expect(audit.every(a => a.shouldQueue === false)).toBe(true)

    const filtered = await inspectAppEvents({ base: root, event: 'order:' })
    expect(filtered.every(e => e.event.startsWith('order:'))).toBe(true)
    expect(filtered.length).toBe(3)

    const formatted = formatEventList(all)
    expect(formatted).toContain('QUEUED (emails)')
    expect(formatted).toContain('SYNC')
    expect(formatted).toContain('SendWelcomeEmail')
    expect(formatted).toContain('AuditLogger')

    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      const piped = formatEventList(all)
      expect(piped).toContain('SendWelcomeEmail')
      expect(piped).not.toContain('┌')
    }
    finally {
      if (originalIsTTY)
        Object.defineProperty(process.stdout, 'isTTY', originalIsTTY)
      else
        delete (process.stdout as { isTTY?: boolean }).isTTY
    }
  })
})

describe('queue:restart and schedule:interrupt signals', () => {
  it('writes and reads queue restart and schedule interrupt signal timestamps', async () => {
    const dir = makeTempDir('stacks-signals-')
    const queueFile = join(dir, 'queue-restart.timestamp')
    const scheduleFile = join(dir, 'schedule-interrupt.timestamp')

    const qTs = await signalQueueRestart({ filePath: queueFile })
    expect(await getQueueRestartTimestamp({ filePath: queueFile })).toBe(qTs)
    await clearQueueRestartSignal({ filePath: queueFile })
    expect(await getQueueRestartTimestamp({ filePath: queueFile })).toBeNull()

    const sTs = await signalScheduleInterrupt({ filePath: scheduleFile })
    expect(await getScheduleInterruptTimestamp({ filePath: scheduleFile })).toBe(sTs)
    await clearScheduleInterrupt({ filePath: scheduleFile })
    expect(await getScheduleInterruptTimestamp({ filePath: scheduleFile })).toBeNull()
  })
})

describe('generate:routes (Wayfinder)', () => {
  it('emits strongly-typed TypeScript URL and form helpers from router routes', async () => {
    const dir = makeTempDir('stacks-wayfinder-')
    const router = createStacksRouter()
    router.get('/posts/{post}', 'Actions/PostShowAction').name('posts.show')
    router.delete('/posts/{post}', 'Actions/PostDestroyAction').name('posts.destroy')

    const out = await runGenerateRoutes({
      cwd: dir,
      outputPath: 'resources/functions/routes.ts',
      router,
    })

    expect(out.routeCount).toBe(2)
    expect(existsSync(out.path)).toBe(true)
    const content = readFileSync(out.path, 'utf8')
    expect(content).toContain('export const postsShow')
    expect(content).toContain('export const postsDestroy')
    expect(content).toContain('_method')
    expect(content).toContain('export const routes =')
  })
})

describe('storage:link', () => {
  it('creates public/storage -> storage/app/public symlink, is idempotent, and respects --force', () => {
    const dir = makeTempDir('stacks-storage-link-')

    const first = createStorageLink({ cwd: dir })
    expect(first.status).toBe('linked')
    expect(existsSync(first.target)).toBe(true)
    expect(lstatSync(first.link).isSymbolicLink()).toBe(true)

    const second = createStorageLink({ cwd: dir })
    expect(second.status).toBe('already-linked')

    // Pointing at a different target without --force throws
    const altTarget = join(dir, 'storage/uploads')
    expect(() => createStorageLink({ cwd: dir, target: altTarget })).toThrow('already exists')

    // With --force it replaces the link cleanly
    const forced = createStorageLink({ cwd: dir, target: altTarget, force: true })
    expect(forced.status).toBe('linked')
    expect(lstatSync(forced.link).isSymbolicLink()).toBe(true)
  })
})

describe('stub:publish and all 11 make:* scaffolding generators', () => {
  it('publishes all 15 stub templates, skips existing without --force, and overwrites with --force', () => {
    const dir = makeTempDir('stacks-stubs-')

    const first = publishStubs({ cwd: dir })
    expect(first.published).toHaveLength(STUB_NAMES.length)
    expect(first.skipped).toHaveLength(0)

    const listingAfter = listStubs({ cwd: dir })
    expect(listingAfter.stubs).toHaveLength(STUB_NAMES.length)
    expect(listingAfter.stubs.every(s => s.published)).toBe(true)

    const freshDir = makeTempDir('stacks-stubs-empty-')
    const listingBefore = listStubs({ cwd: freshDir })
    expect(listingBefore.stubs.every(s => !s.published)).toBe(true)

    const eventStub = join(dir, 'stubs/event.stub')
    writeFileSync(eventStub, '// CUSTOM EVENT STUB {{Name}}\n')

    const second = publishStubs({ cwd: dir })
    expect(second.published).toHaveLength(0)
    expect(second.skipped).toHaveLength(STUB_NAMES.length)
    expect(readFileSync(eventStub, 'utf8')).toContain('CUSTOM EVENT STUB')

    const forced = publishStubs({ cwd: dir, force: true })
    expect(forced.published).toHaveLength(STUB_NAMES.length)
    expect(readFileSync(eventStub, 'utf8')).toContain('export class {{Name}}')
  })

  it('generates all 11 make:* artifacts with idiomatic TypeScript and option support', () => {
    const dir = makeTempDir('stacks-make-scaffolds-')

    const event = scaffoldEvent('OrderShipped', { cwd: dir })
    expect(event.path).toEndWith('app/Events/OrderShipped.ts')
    expect(event.content).toContain('export class OrderShipped')
    expect(event.content).toContain('order:shipped')

    const listener = scaffoldListener('SendReceipt', { cwd: dir, event: 'order:shipped', queued: true })
    expect(listener.path).toEndWith('app/Listeners/SendReceipt.ts')
    expect(listener.content).toContain('defineListener')
    expect(listener.content).toContain('shouldQueue: true')
    expect(listener.content).toContain('order:shipped')

    const seeder = scaffoldSeeder('ProductSeeder', { cwd: dir })
    expect(seeder.path).toEndWith('database/seeders/ProductSeeder.ts')
    expect(seeder.content).toContain('extends Seeder')

    const featureTest = scaffoldTest('OrderCheckout', { cwd: dir })
    expect(featureTest.path).toEndWith('tests/feature/OrderCheckout.test.ts')
    expect(featureTest.content).toContain('bun:test')

    const unitTest = scaffoldTest('TaxCalculator', { cwd: dir, unit: true })
    expect(unitTest.path).toEndWith('tests/unit/TaxCalculator.test.ts')

    const resourceCtrl = scaffoldController('PostController', { cwd: dir, resource: true })
    expect(resourceCtrl.path).toEndWith('app/Controllers/PostController.ts')
    expect(resourceCtrl.content).toContain('async create(')
    expect(resourceCtrl.content).toContain('async edit(')

    const apiCtrl = scaffoldController('Api/OrderController', { cwd: dir, api: true })
    expect(apiCtrl.path).toEndWith('app/Controllers/Api/OrderController.ts')
    expect(apiCtrl.content).toContain('async index(')
    expect(apiCtrl.content).toContain('async destroy(')
    expect(apiCtrl.content).not.toContain('async create(')

    const modelCtrl = scaffoldController('Api/ProductController', { cwd: dir, api: true, model: 'Product' })
    expect(modelCtrl.content).toContain("async store(request: RequestInstance<'Product'>)")

    const observer = scaffoldObserver('UserObserver', { cwd: dir, model: 'User' })
    expect(observer.path).toEndWith('app/Observers/UserObserver.ts')
    for (const hook of ['creating', 'created', 'updating', 'updated', 'deleting', 'deleted']) {
      expect(observer.content).toContain(`${hook}(`)
    }
    expect(observer.content).toContain('UserObserverRecord')

    const rule = scaffoldRule('ValidCoupon', { cwd: dir })
    expect(rule.path).toEndWith('app/Rules/ValidCoupon.ts')
    expect(rule.content).toContain('passes(')
    expect(rule.content).toContain('validate(')

    const validator = scaffoldValidator('Auth/UniqueUserEmail', { cwd: dir })
    expect(validator.path).toEndWith('app/Validators/Auth/UniqueUserEmail.ts')
    expect(validator.content).toContain('defineValidator')
    expect(validator.content).toContain('name: \'UniqueUserEmail\'')
    expect(validator.content).toContain('async validate(')

    const channel = scaffoldChannel('OrderChannel', { cwd: dir })
    expect(channel.path).toEndWith('app/Broadcasting/OrderChannel.ts')
    expect(channel.content).toContain('join(')

    const exception = scaffoldException('PaymentRequiredException', { cwd: dir, status: 402 })
    expect(exception.path).toEndWith('app/Exceptions/PaymentRequiredException.ts')
    expect(exception.content).toContain('extends HttpError')
    expect(exception.content).toContain('super(402,')
    expect(exception.content).toContain('report()')
    expect(exception.content).toContain('render(')

    const strEnum = scaffoldEnum('OrderStatus', { cwd: dir })
    expect(strEnum.path).toEndWith('app/Enums/OrderStatus.ts')
    expect(strEnum.content).toContain('Active = \'active\'')

    const intEnum = scaffoldEnum('PriorityLevel', { cwd: dir, backed: 'int' })
    expect(intEnum.path).toEndWith('app/Enums/PriorityLevel.ts')
    expect(intEnum.content).toContain('Active = 1')

    const cast = scaffoldCast('MoneyCast', { cwd: dir })
    expect(cast.path).toEndWith('app/Casts/MoneyCast.ts')
    expect(cast.content).toContain('implements CastsAttributes')
  })

  it('uses custom stubs/<type>.stub when published and supports --dry-run and traversal guard', () => {
    const dir = makeTempDir('stacks-custom-stub-')
    mkdirSync(join(dir, 'stubs'), { recursive: true })
    writeFileSync(join(dir, 'stubs/rule.stub'), '// CUSTOM RULE {{Name}}\nexport class {{Name}} {}\n')

    const dry = scaffoldRule('NoProfanity', { cwd: dir, dryRun: true })
    expect(dry.written).toBe(false)
    expect(dry.usedCustomStub).toBe(true)
    expect(dry.content).toContain('// CUSTOM RULE NoProfanity')
    expect(existsSync(dry.path)).toBe(false)

    const real = scaffoldRule('NoProfanity', { cwd: dir })
    expect(real.written).toBe(true)
    expect(existsSync(real.path)).toBe(true)

    expect(() => scaffoldRule('NoProfanity', { cwd: dir })).toThrow('already exists')
    expect(() => scaffoldRule('../Escape', { cwd: dir })).toThrow('Invalid scaffold name')
  })
})

describe('telemetry local preference persistence', () => {
  it('persists enabled/disabled state and respects DO_NOT_TRACK', async () => {
    const dir = makeTempDir('stacks-telemetry-')
    const cfgPath = join(dir, 'telemetry.json')
    const prevDnt = process.env.DO_NOT_TRACK
    delete process.env.DO_NOT_TRACK

    try {
      expect(isTelemetryEnabled(cfgPath)).toBe(false)
      setTelemetryEnabled(true, cfgPath)
      expect(isTelemetryEnabled(cfgPath)).toBe(true)
      expect(existsSync(cfgPath)).toBe(true)

      const enabledStatus = await telemetry.status(cfgPath)
      expect(enabledStatus.enabled).toBe(true)
      expect(enabledStatus.configuredEnabled).toBe(true)

      process.env.DO_NOT_TRACK = '1'
      expect(isTelemetryEnabled(cfgPath)).toBe(false)
      const dntStatus = await telemetry.status(cfgPath)
      expect(dntStatus.enabled).toBe(false)
      expect(dntStatus.doNotTrack).toBe(true)

      delete process.env.DO_NOT_TRACK
      setTelemetryEnabled(false, cfgPath)
      expect(isTelemetryEnabled(cfgPath)).toBe(false)
    }
    finally {
      if (prevDnt === undefined)
        delete process.env.DO_NOT_TRACK
      else
        process.env.DO_NOT_TRACK = prevDnt
    }
  })
})

describe('production-server.ts Wave A/B wiring', () => {
  it('wires lifecycle, timeouts, proxy timeout, view request scopes, and stx request context', () => {
    const source = readFileSync(join(import.meta.dir, '../src/production-server.ts'), 'utf8')
    expect(source).toContain('installProcessLifecycle')
    expect(source).toContain('resolveServerTimeouts')
    expect(source).toContain('runWithViewRequestScopes')
    expect(source).toContain('buildStxRequestContext')
    expect(source).toContain('{ timeoutMs: timeouts.proxyTimeoutMs }')
    expect(source).toContain('idleTimeout: timeouts.idleTimeout')
  })
})

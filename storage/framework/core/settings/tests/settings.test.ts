import type { SettingsCache, SettingsSqlExecutor, SettingsUpdateEvent } from '../src'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  DatabaseSettingsStore,
  defineSettings,
  isEncryptedPayload,
  MemorySettingsStore,
  REDACTED_VALUE,
  Settings,
  SettingsEncryptionError,
  SettingsError,
  SettingsManager,
  SettingsValidationError,
} from '../src'

const TEST_KEY = `base64:${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 7) & 0xFF)).toString('base64')}`

describe('@stacksjs/settings', () => {
  beforeEach(() => {
    Settings.reset()
    Settings.setEncryptionKey(TEST_KEY)
    Settings.useEventDispatcher(null)
  })

  afterEach(() => {
    Settings.reset()
  })

  it('returns typed defaults on reads and persists validated updates via MemorySettingsStore', async () => {
    const SiteSettings = defineSettings('site', {
      schema: {
        name: { type: 'string', default: 'Stacks', min: 1, max: 60 },
        maintenanceMode: { type: 'boolean', default: false },
        maxUploadMb: { type: 'number', default: 25, min: 1, max: 500 },
        allowedOrigins: { type: 'array', default: ['https://stacksjs.com'] as string[] },
        theme: { type: 'string', default: 'light', enum: ['light', 'dark'] as const },
      },
    })

    expect(await Settings.get(SiteSettings, 'name')).toBe('Stacks')
    expect(await Settings.get('site', 'maxUploadMb')).toBe(25)
    expect(await Settings.all(SiteSettings)).toEqual({
      name: 'Stacks',
      maintenanceMode: false,
      maxUploadMb: 25,
      allowedOrigins: ['https://stacksjs.com'],
      theme: 'light',
    })

    await Settings.set(SiteSettings, { name: 'Acme Corp', maintenanceMode: true, theme: 'dark' })
    expect(await Settings.get(SiteSettings, 'name')).toBe('Acme Corp')
    expect(await Settings.get(SiteSettings, 'maintenanceMode')).toBe(true)
    expect(await Settings.get(SiteSettings, 'theme')).toBe('dark')

    // Forget a single key -> reverts to default
    await Settings.forget(SiteSettings, 'name')
    expect(await Settings.get(SiteSettings, 'name')).toBe('Stacks')
    expect(await Settings.get(SiteSettings, 'maintenanceMode')).toBe(true)

    // Forget entire group -> all revert to defaults
    await Settings.forget(SiteSettings)
    expect(await Settings.get(SiteSettings, 'maintenanceMode')).toBe(false)
  })

  it('counts string limits in characters, so emoji are not counted twice', async () => {
    const Profile = defineSettings('profile_chars', {
      schema: { motto: { type: 'string', default: '', max: 10 } },
    })
    await Settings.set(Profile, { motto: '🚀'.repeat(10) })
    expect(await Settings.get(Profile, 'motto')).toBe('🚀'.repeat(10))
    await expect(Settings.set(Profile, { motto: '🚀'.repeat(11) })).rejects.toThrow(/at most 10 characters/)
  })

  it('validates writes strictly and rejects unknown keys, type mismatches, and range violations', async () => {
    const BillingSettings = defineSettings('billing', {
      schema: {
        taxRate: { type: 'number', default: 0, min: 0, max: 100 },
        currency: { type: 'string', default: 'USD', enum: ['USD', 'EUR', 'GBP'] },
        contactEmail: {
          type: 'string',
          default: 'billing@example.com',
          validate: v => v.includes('@') || 'must contain @',
        },
      },
    })

    await expect(Settings.set(BillingSettings, { taxRate: 150 })).rejects.toThrow(SettingsValidationError)
    await expect(Settings.set(BillingSettings, { currency: 'BTC' })).rejects.toThrow(SettingsValidationError)
    await expect(Settings.set(BillingSettings, { contactEmail: 'invalid' })).rejects.toThrow('must contain @')
    await expect(Settings.set('billing', { unknownKey: 'nope' } as Record<string, unknown>)).rejects.toThrow(SettingsValidationError)
    // Failed writes leave defaults untouched
    expect(await Settings.get(BillingSettings, 'taxRate')).toBe(0)
  })

  it('supports custom validator schemas (safeParse / parse / validate)', async () => {
    const CustomSettings = defineSettings('custom', {
      schema: {
        defaults: { retries: 3, endpoint: 'https://api.example.com' },
        safeParse(input: unknown) {
          const obj = input as { retries: number, endpoint: string }
          if (typeof obj.retries !== 'number' || obj.retries < 0)
            return { success: false as const, error: new Error('retries must be >= 0') }
          return { success: true as const, data: obj }
        },
      },
    })

    await Settings.set(CustomSettings, { retries: 5 })
    expect(await Settings.get(CustomSettings, 'retries')).toBe(5)
    await expect(Settings.set(CustomSettings, { retries: -1 })).rejects.toThrow(SettingsValidationError)
  })

  it('transparently encrypts listed fields with AES-256-GCM at rest and binds AAD to group/key/tenant', async () => {
    const store = new MemorySettingsStore()
    Settings.useStore(store)

    const MailSettings = defineSettings('mail', {
      schema: {
        host: { type: 'string', default: 'smtp.example.com' },
        apiKey: { type: 'string', default: '' },
      },
      encrypted: ['apiKey'],
    })

    await Settings.set(MailSettings, { host: 'smtp.postmarkapp.com', apiKey: 'pm_secret_987654' })

    // Verify stored payload is ciphertext, not plaintext
    const rawRecords = store.dump()
    const rawHost = rawRecords.find(r => r.name === 'host')!
    const rawApiKey = rawRecords.find(r => r.name === 'apiKey')!
    expect(rawHost.encrypted).toBe(false)
    expect(rawHost.payload).toBe('"smtp.postmarkapp.com"')
    expect(rawApiKey.encrypted).toBe(true)
    expect(isEncryptedPayload(rawApiKey.payload)).toBe(true)
    expect(rawApiKey.payload).not.toContain('pm_secret_987654')

    // Transparent decryption on read
    await Settings.clearCache()
    expect(await Settings.get(MailSettings, 'apiKey')).toBe('pm_secret_987654')

    // Wrong key fails authentication
    Settings.setEncryptionKey('base64:' + Buffer.alloc(32, 9).toString('base64'))
    await Settings.clearCache()
    await expect(Settings.get(MailSettings, 'apiKey')).rejects.toThrow(SettingsEncryptionError)

    // Transplanting ciphertext to another key fails AAD check
    Settings.setEncryptionKey(TEST_KEY)
    await store.setMany([{
      group: 'mail',
      name: 'host',
      tenantId: '',
      payload: rawApiKey.payload,
      encrypted: true,
      updatedAt: new Date().toISOString(),
    }])
    await Settings.clearCache()
    await expect(Settings.get(MailSettings, 'host')).rejects.toThrow(SettingsEncryptionError)
  })

  it('persists and reloads settings in SQLite via DatabaseSettingsStore and generates cross-dialect DDL', async () => {
    const db = new Database(':memory:')
    const sqlStore = new DatabaseSettingsStore({ database: db, dialect: 'sqlite' })
    Settings.useStore(sqlStore)

    const AppSettings = defineSettings('app', {
      schema: {
        title: { type: 'string', default: 'My App' },
        secretToken: { type: 'string', default: '' },
      },
      encrypted: ['secretToken'],
    })

    await Settings.set(AppSettings, { title: 'Production App', secretToken: 'tok_live_xyz' })
    await Settings.clearCache()

    // Inspect SQLite row directly to verify encryption at rest
    const rows = db.query('SELECT setting_group, name, payload, encrypted FROM app_settings').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(2)
    const tokenRow = rows.find(r => r.name === 'secretToken')!
    expect(tokenRow.encrypted).toBe(1)
    expect(String(tokenRow.payload)).not.toContain('tok_live_xyz')

    // Upsert updates existing row
    await Settings.set(AppSettings, { title: 'Updated App' })
    await Settings.clearCache()
    expect(await Settings.get(AppSettings, 'title')).toBe('Updated App')
    expect(await Settings.get(AppSettings, 'secretToken')).toBe('tok_live_xyz')

    // Forget removes row
    await Settings.forget(AppSettings, 'secretToken')
    await Settings.clearCache()
    expect(await Settings.get(AppSettings, 'secretToken')).toBe('')

    // Cross-dialect DDL + Postgres/MySQL placeholder & upsert generation
    expect(DatabaseSettingsStore.schemaSql('sqlite')).toContain('PRIMARY KEY (setting_group, name, tenant_id)')
    expect(DatabaseSettingsStore.schemaSql('postgres')).toContain('BOOLEAN NOT NULL DEFAULT FALSE')
    expect(DatabaseSettingsStore.schemaSql('mysql')).toContain('LONGTEXT NOT NULL')

    const pgSql: string[] = []
    const pgExec: SettingsSqlExecutor = {
      dialect: 'postgres',
      query: async (sql) => { pgSql.push(sql); return [] },
      execute: async (sql) => { pgSql.push(sql) },
    }
    const pgStore = new DatabaseSettingsStore({ executor: pgExec })
    await pgStore.setMany([{
      group: 'app',
      name: 'title',
      tenantId: '',
      payload: '"Hi"',
      encrypted: false,
      updatedAt: new Date().toISOString(),
    }])
    expect(pgSql.some(s => s.includes('$1, $2, $3, $4, $5, $6') && s.includes('ON CONFLICT'))).toBe(true)

    const mysqlSql: string[] = []
    const mysqlExec: SettingsSqlExecutor = {
      dialect: 'mysql',
      query: async (sql) => { mysqlSql.push(sql); return [] },
      execute: async (sql) => { mysqlSql.push(sql) },
    }
    const mysqlStore = new DatabaseSettingsStore({ executor: mysqlExec })
    await mysqlStore.setMany([{
      group: 'app',
      name: 'title',
      tenantId: '',
      payload: '"Hi"',
      encrypted: false,
      updatedAt: new Date().toISOString(),
    }])
    expect(mysqlSql.some(s => s.includes('ON DUPLICATE KEY UPDATE'))).toBe(true)

    db.close()
  })

  it('caches reads and invalidates automatically on set and forget', async () => {
    let storeReads = 0
    const inner = new MemorySettingsStore()
    const countingStore = {
      getGroup: async (g: string, t: string) => { storeReads++; return inner.getGroup(g, t) },
      get: (g: string, n: string, t: string) => inner.get(g, n, t),
      setMany: (r: any) => inner.setMany(r),
      delete: (g: string, n: string, t: string) => inner.delete(g, n, t),
      deleteGroup: (g: string, t: string) => inner.deleteGroup(g, t),
    }

    const manager = new SettingsManager(countingStore)
    manager.useEventDispatcher(null)
    const CacheGroup = defineSettings('cached', {
      schema: { flag: { type: 'boolean', default: false } },
      cacheTtl: 60_000,
    })
    manager.register(CacheGroup)

    await manager.get(CacheGroup, 'flag')
    await manager.get(CacheGroup, 'flag')
    expect(storeReads).toBe(1) // second read served from cache

    await manager.set(CacheGroup, { flag: true })
    const afterSet = await manager.get(CacheGroup, 'flag')
    expect(afterSet).toBe(true)
    // set() reads bypassing cache (2) + invalidated next get() reads fresh (3), then cached
    await manager.get(CacheGroup, 'flag')
    expect(storeReads).toBe(3)

    await manager.forget(CacheGroup, 'flag')
    expect(await manager.get(CacheGroup, 'flag')).toBe(false)
    expect(storeReads).toBe(4)
  })

  it('isolates tenant-scoped settings and fails closed when tenantId is omitted', async () => {
    const TenantSettings = defineSettings('tenant-prefs', {
      schema: {
        brandName: { type: 'string', default: 'Default Brand' },
        webhookKey: { type: 'string', default: '' },
      },
      encrypted: ['webhookKey'],
      tenantScoped: true,
    })

    // @ts-expect-error tenant-scoped definitions require tenantId at compile time too
    await expect(Settings.get(TenantSettings, 'brandName')).rejects.toThrow(SettingsError)
    // @ts-expect-error tenant-scoped definitions require tenantId at compile time too
    await expect(Settings.set(TenantSettings, { brandName: 'No Tenant' })).rejects.toThrow(SettingsError)

    await Settings.set(TenantSettings, { brandName: 'Alpha', webhookKey: 'wh_alpha' }, { tenantId: 'tenant-a' })
    await Settings.set(TenantSettings, { brandName: 'Beta', webhookKey: 'wh_beta' }, { tenantId: 'tenant-b' })

    expect(await Settings.get(TenantSettings, 'brandName', { tenantId: 'tenant-a' })).toBe('Alpha')
    expect(await Settings.get(TenantSettings, 'webhookKey', { tenantId: 'tenant-a' })).toBe('wh_alpha')
    expect(await Settings.get(TenantSettings, 'brandName', { tenantId: 'tenant-b' })).toBe('Beta')
    expect(await Settings.get(TenantSettings, 'webhookKey', { tenantId: 'tenant-b' })).toBe('wh_beta')
  })

  it('emits audit callbacks and settings.updated events with encrypted values redacted', async () => {
    const callbackEvents: SettingsUpdateEvent[] = []
    const dispatchedEvents: Array<{ name: string, payload: SettingsUpdateEvent }> = []

    const unsub = Settings.onUpdated((evt) => { callbackEvents.push(evt) })
    Settings.useEventDispatcher((name, payload) => { dispatchedEvents.push({ name, payload }) })

    const PaymentsSettings = defineSettings('payments', {
      schema: {
        mode: { type: 'string', default: 'test' },
        stripeSecret: { type: 'string', default: '' },
      },
      encrypted: ['stripeSecret'],
    })

    await Settings.set(PaymentsSettings, { mode: 'live', stripeSecret: 'sk_live_supersecret' }, { actor: 'admin@example.com' })

    expect(callbackEvents).toHaveLength(1)
    expect(callbackEvents[0]).toMatchObject({
      group: 'payments',
      action: 'set',
      keys: ['mode', 'stripeSecret'],
      values: { mode: 'live', stripeSecret: REDACTED_VALUE },
      actor: 'admin@example.com',
    })
    expect(JSON.stringify(callbackEvents[0])).not.toContain('sk_live_supersecret')

    expect(dispatchedEvents).toHaveLength(1)
    expect(dispatchedEvents[0]!.name).toBe('settings.updated')
    expect(dispatchedEvents[0]!.payload.values.stripeSecret).toBe(REDACTED_VALUE)

    unsub()
    await Settings.forget(PaymentsSettings, 'stripeSecret')
    expect(callbackEvents).toHaveLength(1) // unsubscribed
    expect(dispatchedEvents).toHaveLength(2)
    expect(dispatchedEvents[1]!.payload.action).toBe('forget')
    expect(dispatchedEvents[1]!.payload.values.stripeSecret).toBe(REDACTED_VALUE)
  })

  it('leaves all previous values intact when a later SQL row fails', async () => {
    const database = new Database(':memory:')
    try {
      Settings.useStore(new DatabaseSettingsStore({ database }))
      const site = defineSettings('site', {
        schema: { title: { type: 'string', default: '' }, live: { type: 'boolean', default: false } },
      })
      await Settings.set(site, { title: 'before' })
      database.exec(`CREATE TRIGGER reject_live BEFORE INSERT ON app_settings
        WHEN NEW.name = 'live' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`)
      await expect(Settings.set(site, { title: 'after', live: true })).rejects.toThrow('unavailable')
      expect(await Settings.all(site, { bypassCache: true })).toEqual({ title: 'before', live: false })
    }
    finally {
      database.close()
    }
  })

  it('keeps tenant and group boundaries distinct in the cache and store', async () => {
    const schema = { label: { type: 'string' as const, default: '' } }
    for (const separator of ['::', '\u0000']) {
      const left = defineSettings(`west${separator}brand`, { schema, tenantScoped: true })
      const right = defineSettings('brand', { schema, tenantScoped: true })
      const first = { tenantId: 'north' }
      const second = { tenantId: `north${separator}west` }
      await Settings.set(left, { label: 'one' }, first)
      await Settings.set(right, { label: 'two' }, second)
      expect(await Settings.get(left, 'label', first)).toBe('one')
      expect(await Settings.get(right, 'label', second)).toBe('two')
    }
  })

  it('keeps an in-flight write and whole-group forget on their original store', async () => {
    const site = defineSettings('site', { schema: { title: { type: 'string', default: '' } } })
    const original = Settings.getStore()
    const replacement = new MemorySettingsStore()
    const saving = Settings.set(site, { title: 'original' })
    Settings.useStore(replacement)
    await saving
    expect(await replacement.getGroup('site', '')).toEqual([])
    await Settings.set(site, { title: 'replacement' })
    Settings.useStore(original)
    expect(await Settings.get(site, 'title')).toBe('original')
    const forgetting = Settings.forget(site)
    Settings.useStore(replacement)
    await forgetting
    expect(await Settings.get(site, 'title')).toBe('replacement')
    expect(await original.getGroup('site', '')).toEqual([])
  })

  it('never caches an old read that finishes after a write', async () => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    class SlowStore extends MemorySettingsStore {
      override async getGroup(group: string, tenantId: string) {
        const rows = await super.getGroup(group, tenantId)
        if (!startedRead) {
          startedRead = true
          started.resolve()
          await resume.promise
        }
        return rows
      }
    }
    let startedRead = false
    Settings.useStore(new SlowStore())
    const site = defineSettings('site', { schema: { title: { type: 'string', default: '' } } })
    const reading = Settings.all(site)
    await started.promise
    await Settings.set(site, { title: 'new' })
    resume.resolve()
    await reading
    expect(await Settings.get(site, 'title')).toBe('new')
  })

  it('invalidates adapters without a clear method on store replacement and explicit flush', async () => {
    const entries = new Map<string, unknown>()
    const cache: SettingsCache = {
      get: <T>(key: string) => entries.get(key) as T | undefined,
      set(key, value) { entries.set(key, value) },
      delete(key) { entries.delete(key) },
    }
    Settings.useCache(cache)
    const site = defineSettings('site', { schema: { title: { type: 'string', default: '' } } })
    await Settings.set(site, { title: 'old' })
    expect(await Settings.get(site, 'title')).toBe('old')
    const store = new MemorySettingsStore()
    Settings.useStore(store)
    expect(await Settings.get(site, 'title')).toBe('')
    Settings.useCache(cache)
    expect(await Settings.get(site, 'title')).toBe('')
    const writer = new SettingsManager(store)
    writer.useEventDispatcher(null)
    await writer.set(site, { title: 'new' })
    await Settings.clearCache()
    Settings.useCache({ ...cache })
    expect(await Settings.get(site, 'title')).toBe('new')
  })

  it('validates concurrent partial updates against the last committed group', async () => {
    const limits = defineSettings('limits', {
      schema: {
        defaults: { low: 0, high: 100 },
        parse(input: unknown) {
          const range = input as { low: number, high: number }
          if (range.low > range.high) throw new Error('invalid range')
          return range
        },
      },
    })
    const updates = await Promise.allSettled([
      Settings.set(limits, { low: 80 }),
      Settings.set(limits, { high: 50 }),
    ])
    expect(updates.map(update => update.status)).toEqual(['fulfilled', 'rejected'])
    expect(await Settings.all(limits)).toEqual({ low: 80, high: 100 })
    await Settings.set(limits, { high: 90 })
    expect(await Settings.all(limits)).toEqual({ low: 80, high: 90 })
  })

  it('snapshots nested input and the audit actor when the write starts', async () => {
    const site = defineSettings('site', { schema: { tags: { type: 'array', default: [] as string[] } } })
    const values = { tags: ['before'] }
    const options = { actor: 'alice' }
    const events: SettingsUpdateEvent[] = []
    Settings.onUpdated(event => { events.push(event) })
    const saving = Settings.set(site, values, options)
    values.tags[0] = 'after'
    options.actor = 'bob'
    await saving
    expect(await Settings.get(site, 'tags')).toEqual(['before'])
    expect(events[0]?.actor).toBe('alice')
  })

  it('rejects lossy or unserializable JSON before persisting any field', async () => {
    defineSettings('profile', {
      schema: { title: { type: 'string', default: '' }, details: { type: 'json', default: {} } },
    })
    const cyclic: Record<string, unknown> = {}
    cyclic.nested = cyclic
    for (const details of [{ amount: Number.NaN }, [undefined], { id: 1n }, cyclic]) {
      await expect(Settings.set('profile', { title: 'invalid', details })).rejects.toThrow(SettingsValidationError)
    }
    expect(await Settings.get('profile', 'title')).toBe('')
  })

  it('isolates audit subscribers and dispatches the original event', async () => {
    const prefs = defineSettings('prefs', { schema: { tags: { type: 'array', default: [] as string[] } } })
    const received: SettingsUpdateEvent[] = []
    Settings.onUpdated((event) => {
      event.keys.length = 0
      const tags = event.values.tags as string[]
      tags.push('mutated')
    })
    Settings.onUpdated((event) => { received.push(event) })
    Settings.useEventDispatcher((name, event) => {
      if (name === 'settings.updated') received.push(event)
    })
    await Settings.set(prefs, { tags: ['original'] })
    expect(received).toHaveLength(2)
    for (const event of received) {
      expect(event.keys).toEqual(['tags'])
      expect(event.values.tags).toEqual(['original'])
    }
  })
})

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { configureOrm, getDatabase } from 'bun-query-builder'
import { acquireDbConfigLock, DB } from '@stacksjs/database'
import {
  clearObservers,
  defineModel,
  MissingTenantError,
  ModelNotFoundError,
  MultipleRecordsFoundError,
  observe,
  StaleObjectError,
  Tenancy,
  withoutEvents,
} from '../src'

describe('ORM Round 2 parity suite', () => {
  let sqlite: Database
  let releaseDbConfigLock: () => void

  const Account = defineModel({
    name: 'R2Account',
    table: 'r2_accounts',
    primaryKey: 'id',
    autoIncrement: true,
    hidden: ['apiSecret'],
    attributes: {
      name: { type: 'string', fillable: true },
      email: { type: 'string', fillable: true },
      role: { type: 'string', fillable: true, default: 'member' },
      credits: { type: 'number', fillable: true, default: 0 },
      points: { type: 'number', fillable: true, default: 0 },
      apiSecret: { type: 'string', fillable: true },
      statusNote: { type: 'string', fillable: true },
      deletedAt: { type: 'string', fillable: true },
    },
    get: {
      displayLabel: (m: any) => `${m.name} <${m.email}>`,
    },
    hasOne: {
      profile: {
        model: 'R2Profile',
        foreignKey: 'account_id',
        withDefault: { bio: 'No bio yet' },
      },
      customProfile: {
        model: 'R2Profile',
        foreignKey: 'account_id',
        withDefault: (profile: any, account: any) => {
          profile.bio = `Default bio for ${account.name}`
          return profile
        },
      },
    },
    hasMany: {
      notes: { model: 'R2Note', foreignKey: 'account_id' },
    },
    traits: { useTimestamps: true, useSoftDeletes: true },
  } as const) as any

  const Profile = defineModel({
    name: 'R2Profile',
    table: 'r2_profiles',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      accountId: { type: 'number', fillable: true },
      bio: { type: 'string', fillable: true },
    },
    belongsTo: {
      account: {
        model: 'R2Account',
        foreignKey: 'account_id',
        withDefault: { name: 'Guest Account', email: 'guest@example.com' },
      },
    },
  } as const) as any

  const Note = defineModel({
    name: 'R2Note',
    table: 'r2_notes',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      accountId: { type: 'number', fillable: true },
      body: { type: 'string', fillable: true },
    },
    belongsTo: {
      account: {
        model: 'R2Account',
        foreignKey: 'account_id',
        withDefault: { name: 'Anonymous' },
      },
    },
  } as const) as any

  const Document = defineModel({
    name: 'R2Document',
    table: 'r2_documents',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
      content: { type: 'string', fillable: true },
      version: { type: 'number', fillable: true, default: 1 },
    },
    traits: {
      useTimestamps: true,
      optimisticLocking: true,
    },
  } as const) as any

  const Ledger = defineModel({
    name: 'R2Ledger',
    table: 'r2_ledgers',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      label: { type: 'string', fillable: true },
      lockVersion: { type: 'number', fillable: true, default: 1 },
    },
    traits: {
      optimisticLocking: { column: 'lock_version' },
    },
  } as const) as any

  const Project = defineModel({
    name: 'R2Project',
    table: 'r2_projects',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
      tenantId: { type: 'number', fillable: true },
    },
    traits: {
      belongsToTenant: true,
    },
  } as const) as any

  const StrictSecret = defineModel({
    name: 'R2StrictSecret',
    table: 'r2_strict_secrets',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      keyName: { type: 'string', fillable: true },
      orgId: { type: 'string', fillable: true },
    },
    traits: {
      belongsToTenant: { column: 'org_id', required: true },
    },
  } as const) as any

  beforeAll(async () => {
    releaseDbConfigLock = await acquireDbConfigLock()
    configureOrm({ database: ':memory:' })
    sqlite = getDatabase()

    sqlite.run(`CREATE TABLE r2_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      email TEXT UNIQUE,
      role TEXT DEFAULT 'member',
      credits INTEGER DEFAULT 0,
      points INTEGER DEFAULT 0,
      api_secret TEXT,
      status_note TEXT,
      deleted_at TEXT,
      created_at TEXT,
      updated_at TEXT
    )`)
    sqlite.run(`CREATE TABLE r2_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER,
      bio TEXT
    )`)
    sqlite.run(`CREATE TABLE r2_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER,
      body TEXT
    )`)
    sqlite.run(`CREATE TABLE r2_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT UNIQUE,
      content TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT,
      updated_at TEXT
    )`)
    sqlite.run(`CREATE TABLE r2_ledgers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT,
      lock_version INTEGER NOT NULL DEFAULT 1
    )`)
    sqlite.run(`CREATE TABLE r2_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      tenant_id INTEGER
    )`)
    sqlite.run(`CREATE TABLE r2_strict_secrets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_name TEXT,
      org_id TEXT
    )`)
  })

  beforeEach(() => {
    sqlite.run('DELETE FROM r2_notes')
    sqlite.run('DELETE FROM r2_profiles')
    sqlite.run('DELETE FROM r2_accounts')
    sqlite.run('DELETE FROM r2_documents')
    sqlite.run('DELETE FROM r2_ledgers')
    sqlite.run('DELETE FROM r2_projects')
    sqlite.run('DELETE FROM r2_strict_secrets')
    clearObservers()
    Tenancy.clear()
  })

  afterEach(() => {
    clearObservers()
    Tenancy.clear()
  })

  afterAll(() => {
    clearObservers()
    Tenancy.clear()
    releaseDbConfigLock()
  })

  describe('Row-level locking (.lockForUpdate / .sharedLock)', () => {
    it('records lock intent, executes safely on SQLite, and emits FOR UPDATE / FOR SHARE for Postgres & MySQL', async () => {
      await Account.create({ name: 'Ada', email: 'ada@lock.test' })

      const updateQb = Account.where('email', 'ada@lock.test').lockForUpdate()
      expect(updateQb.getLockMode()).toBe('update')
      expect(updateQb.toSql({ dialect: 'postgres' }).sql).toMatch(/FOR UPDATE$/)
      expect(updateQb.toSql({ dialect: 'mysql' }).sql).toMatch(/FOR UPDATE$/)
      expect(updateQb.toSql({ dialect: 'sqlite' }).sql).not.toContain('FOR UPDATE')

      const rows = await updateQb.get()
      expect(rows.length).toBe(1)
      expect(rows[0].name).toBe('Ada')

      const shareQb = Account.sharedLock().where('email', 'ada@lock.test')
      expect(shareQb.getLockMode()).toBe('share')
      expect(shareQb.toSql({ dialect: 'postgres' }).sql).toMatch(/FOR SHARE$/)
      expect(shareQb.toSql({ dialect: 'mysql' }).sql).toMatch(/FOR SHARE$/)
      const sharedRows = await shareQb.get()
      expect(sharedRows.length).toBe(1)
    })
  })

  describe('Conditional builder methods (.when 3-arg, .unless, .tap)', () => {
    it('supports when(cond, cb, defaultCb), unless(cond, cb, defaultCb), and tap(cb)', async () => {
      await Account.create({ name: 'Alice', email: 'alice@c.test', role: 'admin', credits: 100 })
      await Account.create({ name: 'Bob', email: 'bob@c.test', role: 'member', credits: 10 })

      const tapped: string[] = []
      const admins = await Account.query()
        .when(
          'admin',
          (q: any, role: string) => q.where('role', role),
          (q: any) => q.where('role', 'member'),
        )
        .tap((q: any) => tapped.push(q.toSql().sql))
        .get()
      expect(admins.map((a: any) => a.name)).toEqual(['Alice'])
      expect(tapped.length).toBe(1)

      const fallbackMembers = await Account.query()
        .when(
          null,
          (q: any) => q.where('role', 'admin'),
          (q: any) => q.where('role', 'member'),
        )
        .get()
      expect(fallbackMembers.map((a: any) => a.name)).toEqual(['Bob'])

      const viaUnless = await Account.unless(
        false,
        (q: any) => q.where('credits', '>=', 50),
        (q: any) => q.where('credits', '<', 50),
      ).get()
      expect(viaUnless.map((a: any) => a.name)).toEqual(['Alice'])

      const viaUnlessDefault = await Account.unless(
        true,
        (q: any) => q.where('credits', '>=', 50),
        (q: any) => q.where('credits', '<', 50),
      ).get()
      expect(viaUnlessDefault.map((a: any) => a.name)).toEqual(['Bob'])
    })
  })

  describe('Model convenience methods', () => {
    it('supports createOrFirst, firstOrNew, and insertOrIgnore', async () => {
      // createOrFirst inserts when missing, catches unique conflict and returns existing row
      const created = await Account.createOrFirst({ email: 'race@test.dev' }, { name: 'First' })
      expect(created.name).toBe('First')
      const raced = await Account.createOrFirst({ email: 'race@test.dev' }, { name: 'Second' })
      expect(raced.id).toBe(created.id)
      expect(raced.name).toBe('First')

      // firstOrNew returns existing persisted model or unsaved instance
      const existing = await Account.firstOrNew({ email: 'race@test.dev' }, { name: 'Ignored' })
      expect(existing.id).toBe(created.id)
      expect(existing._exists).toBe(true)

      const unsaved = await Account.firstOrNew({ email: 'brandnew@test.dev' }, { name: 'Unsaved' })
      expect(unsaved._exists).toBe(false)
      expect(unsaved.name).toBe('Unsaved')
      expect(await Account.where('email', 'brandnew@test.dev').count()).toBe(0)
      await unsaved.save()
      expect(await Account.where('email', 'brandnew@test.dev').count()).toBe(1)

      // insertOrIgnore skips unique duplicates and returns inserted count
      const insertedCount = await Account.insertOrIgnore([
        { name: 'Dup', email: 'race@test.dev' },
        { name: 'Fresh1', email: 'fresh1@test.dev' },
        { name: 'Fresh2', email: 'fresh2@test.dev' },
      ])
      expect(insertedCount).toBe(2)
      expect(await Account.count()).toBe(4)
    })

    it('supports value(), soleValue(), findSole(), and findMany()', async () => {
      const a1 = await Account.create({ name: 'Solo', email: 'solo@v.test', role: 'owner' })
      const a2 = await Account.create({ name: 'Duo1', email: 'duo1@v.test', role: 'member' })
      const a3 = await Account.create({ name: 'Duo2', email: 'duo2@v.test', role: 'member' })

      expect(await Account.where('email', 'solo@v.test').value('name')).toBe('Solo')
      expect(await Account.where('email', 'missing@v.test').value('name')).toBeNull()
      expect(await Account.value('email')).toBe('solo@v.test')

      expect(await Account.where('role', 'owner').soleValue('email')).toBe('solo@v.test')
      await expect(Promise.resolve().then(() => Account.where('role', 'none').soleValue('email'))).rejects.toBeInstanceOf(ModelNotFoundError)
      await expect(Promise.resolve().then(() => Account.where('role', 'member').soleValue('email'))).rejects.toBeInstanceOf(MultipleRecordsFoundError)

      const foundSole = await Account.query().findSole(a1.id)
      expect(foundSole.email).toBe('solo@v.test')
      await expect(Promise.resolve().then(() => Account.query().findSole(999_999))).rejects.toBeInstanceOf(ModelNotFoundError)

      const many = await Account.query().findMany([a1.id, a3.id])
      expect(many.map((r: any) => r.id).sort((x: number, y: number) => x - y)).toEqual([a1.id, a3.id])
      expect(await Account.query().findMany([])).toEqual([])
      void a2
    })

    it('supports instance and query-builder increment, decrement, incrementEach, and decrementEach', async () => {
      const a1 = await Account.create({ name: 'Gamer1', email: 'g1@inc.test', credits: 10, points: 50 })
      const a2 = await Account.create({ name: 'Gamer2', email: 'g2@inc.test', credits: 20, points: 100 })

      await a1.increment('credits', 5, { status_note: 'bonus' })
      expect(a1.credits).toBe(15)
      expect(a1.statusNote).toBe('bonus')

      await a1.decrement('points', 10)
      expect(a1.points).toBe(40)

      await a1.incrementEach({ credits: 10, points: 25 }, { status_note: 'combo' })
      expect(a1.credits).toBe(25)
      expect(a1.points).toBe(65)
      expect(a1.statusNote).toBe('combo')

      await a1.decrementEach({ credits: 5, points: 15 })
      expect(a1.credits).toBe(20)
      expect(a1.points).toBe(50)

      // Verify persisted in DB
      const freshA1 = await a1.fresh()
      expect(freshA1.credits).toBe(20)
      expect(freshA1.points).toBe(50)

      // Query-builder bulk incrementEach / decrementEach
      const updated = await Account.where('role', 'member').incrementEach({ credits: 100, points: 200 })
      expect(updated).toBe(2)
      expect((await Account.find(a1.id)).credits).toBe(120)
      expect((await Account.find(a2.id)).points).toBe(300)

      await Account.where('id', a2.id).decrementEach({ credits: 20, points: 50 })
      expect((await Account.find(a2.id)).credits).toBe(100)
      expect((await Account.find(a2.id)).points).toBe(250)
    })

    it('supports is()/isNot(), visibility/append mutators in toJSON(), fresh(relations), and withDefault', async () => {
      const acc = await Account.create({ name: 'Ada', email: 'ada@vis.test', apiSecret: 'top-secret' })
      const sameRef = await Account.find(acc.id)
      const otherAcc = await Account.create({ name: 'Bob', email: 'bob@vis.test', apiSecret: 'bob-secret' })
      const note = await Note.create({ accountId: acc.id, body: 'Hello' })
      const orphanNote = await Note.create({ accountId: null, body: 'Orphan' })

      // is / isNot
      expect(acc.is(sameRef)).toBe(true)
      expect(acc.isNot(sameRef)).toBe(false)
      expect(acc.is(otherAcc)).toBe(false)
      expect(acc.isNot(otherAcc)).toBe(true)
      expect(acc.is(note)).toBe(false)
      expect(acc.is(null)).toBe(false)
      expect(Account.make({ name: 'Unsaved' }).is(Account.make({ name: 'Unsaved' }))).toBe(false)

      // Visibility & appends mutators
      expect(acc.toJSON().api_secret).toBeUndefined()
      acc.makeVisible('api_secret').append('displayLabel')
      const json1 = acc.toJSON()
      expect(json1.api_secret).toBe('top-secret')
      expect(json1.displayLabel).toBe('Ada <ada@vis.test>')

      acc.makeHidden(['email'])
      expect(acc.toJSON().email).toBeUndefined()

      acc.setVisible(['name', 'displayLabel'])
      expect(Object.keys(acc.toJSON()).sort()).toEqual(['displayLabel', 'name'])

      acc.setHidden(['api_secret', 'status_note'])
      expect(acc.toJSON().email).toBe('ada@vis.test')
      expect(acc.toJSON().api_secret).toBeUndefined()

      // fresh(relations) reloads fresh attributes + eager loads relations
      await Account.where('id', acc.id).update({ name: 'Ada Lovelace' })
      const refreshed = await acc.fresh(['notes', 'profile', 'customProfile'])
      expect(refreshed.name).toBe('Ada Lovelace')
      expect(refreshed.notes.length).toBe(1)
      expect(refreshed.notes[0].body).toBe('Hello')

      // withDefault on hasOne (object defaults + callback defaults)
      expect(refreshed.profile.bio).toBe('No bio yet')
      expect(refreshed.customProfile.bio).toBe('Default bio for Ada Lovelace')

      // withDefault on belongsTo
      const loadedOrphan = await Note.with('account').where('id', orphanNote.id).first()
      expect(loadedOrphan.account.name).toBe('Anonymous')

      // When real profile exists, withDefault is NOT used
      await Profile.create({ accountId: acc.id, bio: 'Real Bio' })
      const withReal = await acc.fresh(['profile'])
      expect(withReal.profile.bio).toBe('Real Bio')
    })
  })

  describe('Class & object Model Observers + saveOrFail / updateOrFail', () => {
    it('fires all 11 lifecycle hooks and cancels operations when before-hooks return false', async () => {
      const log: string[] = []

      class AccountObserver {
        retrieved(m: any) { log.push(`retrieved:${m.email}`) }
        saving(m: any) { log.push(`saving:${m.email}`) }
        creating(m: any) { log.push(`creating:${m.email}`) }
        created(m: any) { log.push(`created:${m.email}`) }
        updating(m: any) { log.push(`updating:${m.email}`) }
        updated(m: any) { log.push(`updated:${m.email}`) }
        saved(m: any) { log.push(`saved:${m.email}`) }
        deleting(m: any) { log.push(`deleting:${m.email}`) }
        deleted(m: any) { log.push(`deleted:${m.email}`) }
        restoring(m: any) { log.push(`restoring:${m.email}`) }
        restored(m: any) { log.push(`restored:${m.email}`) }
      }

      Account.observe(AccountObserver)

      const acc = await Account.create({ name: 'Obs', email: 'obs@test.dev' })
      expect(log).toEqual(['saving:obs@test.dev', 'creating:obs@test.dev', 'created:obs@test.dev', 'saved:obs@test.dev'])

      log.length = 0
      const fetched = await Account.find(acc.id)
      expect(log).toEqual(['retrieved:obs@test.dev'])

      log.length = 0
      await fetched.update({ name: 'Obs2' })
      expect(log).toEqual(['saving:obs@test.dev', 'updating:obs@test.dev', 'updated:obs@test.dev', 'saved:obs@test.dev'])

      log.length = 0
      await Account.delete(acc.id)
      expect(log).toEqual(['deleting:obs@test.dev', 'deleted:obs@test.dev'])

      log.length = 0
      await Account.restore(acc.id)
      expect(log).toEqual(['restoring:obs@test.dev', 'restored:obs@test.dev'])

      // Suppressed inside withoutEvents
      log.length = 0
      await withoutEvents(async () => {
        await fetched.update({ name: 'Quiet' })
      })
      expect(log).toEqual([])

      // Cancellation via before-hook returning false + saveOrFail / updateOrFail
      clearObservers(Account)
      observe(Account, {
        creating: (m: any) => m.name !== 'BlockedCreate',
        updating: (m: any) => m.name !== 'BlockedUpdate',
        deleting: () => false,
        restoring: () => false,
      })

      const blocked = await Account.create({ name: 'BlockedCreate', email: 'blocked@test.dev' })
      expect(blocked).toBeNull()
      expect(await Account.where('email', 'blocked@test.dev').count()).toBe(0)

      const ok = await Account.create({ name: 'Allowed', email: 'allowed@test.dev' })
      expect(await ok.update({ name: 'BlockedUpdate' })).toBe(false)
      await expect(Promise.resolve().then(() => ok.updateOrFail({ name: 'BlockedUpdate' }))).rejects.toThrow(/Failed to update/)

      ok.name = 'BlockedUpdate'
      await expect(Promise.resolve().then(() => ok.saveOrFail())).rejects.toThrow(/Failed to save/)

      ok.name = 'AllowedUpdate'
      const savedOk = await ok.saveOrFail()
      expect(savedOk.name).toBe('AllowedUpdate')

      expect(await Account.delete(ok.id)).toBe(false)
      expect(await Account.find(ok.id)).toBeTruthy()
    })
  })

  describe('Optimistic Locking trait', () => {
    it('rejects a changed primary key before a locked save can overwrite another row', async () => {
      const first = await Document.create({ title: 'First', content: 'Draft' })
      const second = await Document.create({ title: 'Second', content: 'Independent' })
      first.id = second.id
      first.content = 'Revised'
      await expect(Promise.resolve().then(() => first.save())).rejects.toThrow(/primary key/)
      expect(Document.find(second.id).content).toBe('Independent')
    })

    it('invalidates stale instances after an upsert with explicit update columns', async () => {
      const stale = await Document.create({ title: 'Spec', content: 'Initial' })
      await Document.upsert([{ title: 'Spec', content: 'Current' }], 'title', ['content'])
      expect(Document.find(stale.id).version).toBe(2)
      await expect(Promise.resolve().then(() => stale.update({ content: 'Stale' }))).rejects.toBeInstanceOf(StaleObjectError)
    })

    it('checks a stale custom version supplied by attribute name on static update', async () => {
      const entry = await Ledger.create({ label: 'Initial' })
      await Ledger.update(entry.id, { label: 'Current', lockVersion: 1 })
      await expect(Promise.resolve().then(() => Ledger.update(entry.id, { label: 'Stale', lockVersion: 1 }))).rejects.toBeInstanceOf(StaleObjectError)
      expect(Ledger.find(entry.id).label).toBe('Current')
    })

    it('increments version on save and throws StaleObjectError on concurrent stale update', async () => {
      const doc = await Document.create({ title: 'Spec v1', content: 'Initial' })
      expect(doc.version).toBe(1)

      const copyA = await Document.find(doc.id)
      const copyB = await Document.find(doc.id)

      // copyA saves cleanly -> version becomes 2 in DB and in memory
      copyA.title = 'Spec v2'
      await copyA.save()
      expect(copyA.version).toBe(2)

      // copyB still holds version 1 -> save must throw StaleObjectError
      copyB.title = 'Stale overwrite'
      await expect(Promise.resolve().then(() => copyB.save())).rejects.toBeInstanceOf(StaleObjectError)

      // DB still has copyA's update
      const latest = await Document.find(doc.id)
      expect(latest.title).toBe('Spec v2')
      expect(latest.version).toBe(2)

      // Static Model.update with stale version also throws StaleObjectError
      await expect(Promise.resolve().then(() => Document.update(doc.id, { title: 'Static stale', version: 1 }))).rejects.toBeInstanceOf(StaleObjectError)

      // Custom column name (`lock_version`)
      const ledger = await Ledger.create({ label: 'Entry 1' })
      expect(ledger.lockVersion).toBe(1)
      const l1 = await Ledger.find(ledger.id)
      const l2 = await Ledger.find(ledger.id)
      await l1.update({ label: 'Entry 2' })
      expect(l1.lockVersion).toBe(2)
      await expect(Promise.resolve().then(() => l2.update({ label: 'Conflict' }))).rejects.toBeInstanceOf(StaleObjectError)
    })
  })

  describe('Multi-Tenancy trait (Tenancy + belongsToTenant)', () => {
    it('auto-fills tenant_id on create, scopes queries, supports withoutTenancy, and isolates async contexts', async () => {
      await Tenancy.run(101, async () => {
        expect(Tenancy.current()).toBe(101)
        expect(Tenancy.isSuspended()).toBe(false)
        const p1 = await Project.create({ title: 'Acme Alpha' })
        expect(p1.tenantId).toBe(101)
      })

      await Tenancy.run(202, async () => {
        const p2 = await Project.create({ title: 'Beta One' })
        expect(p2.tenantId).toBe(202)
      })

      // Concurrent ALS isolation
      const [t101Projects, t202Projects] = await Promise.all([
        Tenancy.run(101, async () => {
          await new Promise(r => setTimeout(r, 5))
          return await Project.all()
        }),
        Tenancy.run(202, async () => {
          await new Promise(r => setTimeout(r, 1))
          return await Project.all()
        }),
      ])

      expect(t101Projects.map((p: any) => p.title)).toEqual(['Acme Alpha'])
      expect(t202Projects.map((p: any) => p.title)).toEqual(['Beta One'])

      // Model.withoutTenancy() bypasses tenant filter
      await Tenancy.run(101, async () => {
        const all = await Project.withoutTenancy().get()
        expect(all.length).toBe(2)

        const suspendedAll = await Tenancy.withoutTenancy(async () => {
          expect(Tenancy.isSuspended()).toBe(true)
          expect(Tenancy.current()).toBeNull()
          return await Project.all()
        })
        expect(suspendedAll.length).toBe(2)
      })

      // Imperative set / clear
      Tenancy.set(101)
      expect(Tenancy.current()).toBe(101)
      expect((await Project.all()).length).toBe(1)
      Tenancy.clear()
      expect(Tenancy.current()).toBeNull()
      expect((await Project.all()).length).toBe(2)
    })

    it('enforces required tenant column and throws MissingTenantError when absent', async () => {
      await expect(Promise.resolve().then(() => StrictSecret.all())).rejects.toBeInstanceOf(MissingTenantError)
      await expect(Promise.resolve().then(() => StrictSecret.create({ keyName: 'k1' }))).rejects.toBeInstanceOf(MissingTenantError)

      await Tenancy.run('org-xyz', async () => {
        const s = await StrictSecret.create({ keyName: 'k1' })
        expect(s.orgId).toBe('org-xyz')
        expect((await StrictSecret.all()).length).toBe(1)
      })

      // withoutTenancy bypasses required check
      const all = await StrictSecret.withoutTenancy().get()
      expect(all.length).toBe(1)
    })

    it('captures ORM queries in DB.pretend() without mutating database', async () => {
      await Account.create({ name: 'Real', email: 'real@pretend.test' })
      const captured = await DB.pretend(async () => {
        await Account.where('email', 'real@pretend.test').get()
      })
      expect(captured.length).toBe(1)
      expect(captured[0]!.sql.toUpperCase()).toContain('SELECT')
      expect(captured[0]!.bindings).toContain('real@pretend.test')
    })
  })
})

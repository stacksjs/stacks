import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { config } from '@stacksjs/config'
import { defineModel, massPrunable } from '../src'
import { exportRecordsStream } from '../src/data-transfer'
import { decryptValue, decryptValueInPlace, EncryptedAttributeError } from '../src/utils/encrypted'

describe('Wave 2 ORM Core Hardening (#69, #70, #72, #73, #74, #75, #76, #77, #78)', () => {
  let sqlite: Database
  const origAppKey = process.env.APP_KEY
  const origThrowDecrypt = config.database?.encryptedAttributes?.throwOnDecryptFailure

  beforeAll(() => {
    sqlite = new Database(':memory:')
    configureOrm({
      dialect: 'sqlite',
      database: sqlite as any,
    })

    sqlite.exec(`
      CREATE TABLE w2_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        password TEXT NOT NULL DEFAULT '',
        balance INTEGER NOT NULL DEFAULT 0,
        meta TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE w2_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sku TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        price INTEGER NOT NULL DEFAULT 0,
        created_at TEXT,
        updated_at TEXT
      );
    `)
  })

  beforeEach(() => {
    sqlite.exec('DELETE FROM w2_users; DELETE FROM w2_items;')
  })

  afterEach(() => {
    if (origAppKey === undefined) delete process.env.APP_KEY
    else process.env.APP_KEY = origAppKey
    if (config.database?.encryptedAttributes) {
      config.database.encryptedAttributes.throwOnDecryptFailure = origThrowDecrypt
    }
  })

  afterAll(() => {
    releaseOrm()
    sqlite.close()
  })

  it('#69 & #75: updateAsync() respects fillable/guarded rules and concurrent async saves do not double-run or skip setters', async () => {
    let setterRuns = 0
    const W2User = defineModel({
      name: 'W2User',
      table: 'w2_users',
      attributes: {
        name: { fillable: true, validation: { rule: 'string' } },
        role: { fillable: false, validation: { rule: 'string' } },
        password: { fillable: true, hidden: true, validation: { rule: 'string' } },
        balance: { fillable: true, validation: { rule: 'number' } },
      },
      set: {
        password: async (attrs: Record<string, unknown>) => {
          setterRuns++
          await Bun.sleep(5)
          return `hashed:${String(attrs.password ?? '')}`
        },
      },
    } as any)

    const u1 = await (W2User as any).create({ name: 'Alice', password: 'pw1', balance: 10 })
    const u2 = await (W2User as any).create({ name: 'Bob', password: 'pw2', balance: 20 })
    setterRuns = 0

    // updateAsync must enforce fillable/guarded (ignoring non-fillable `role`)
    await u1.updateAsync({ name: 'Alice Updated', role: 'superadmin' })
    const row1 = sqlite.query('SELECT name, role FROM w2_users WHERE id = ?').get(u1.id) as { name: string, role: string }
    expect(row1.name).toBe('Alice Updated')
    expect(row1.role).toBe('member')

    // Concurrent async saves with async setters must run setter ONCE per instance (no double-hashing, no skipped setter)
    u1.password = 'next1'
    u2.password = 'next2'
    await Promise.all([u1.saveAsync(), u2.saveAsync()])
    expect(setterRuns).toBe(2)

    const p1 = (sqlite.query('SELECT password FROM w2_users WHERE id = ?').get(u1.id) as { password: string }).password
    const p2 = (sqlite.query('SELECT password FROM w2_users WHERE id = ?').get(u2.id) as { password: string }).password
    expect(p1).toBe('hashed:next1')
    expect(p2).toBe('hashed:next2')
  })

  it('#70: exportRecordsStream() prefers toJSON() over _attributes so hidden fields never leak', async () => {
    const modelLike = {
      _attributes: { id: 1, name: 'Alice', password: 'secret-password', two_factor_secret: 'TOTP123' },
      toJSON() {
        return { id: 1, name: 'Alice' }
      },
    }

    const chunks: string[] = []
    const stream = exportRecordsStream([modelLike], { format: 'ndjson' })
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(decoder.decode(value))
    }
    const output = chunks.join('')
    expect(output).toContain('Alice')
    expect(output).not.toContain('secret-password')
    expect(output).not.toContain('TOTP123')
  })

  it('#72: massPrunable() refuses unfiltered DELETE and handles subqueries safely', async () => {
    const W2Item = defineModel({
      name: 'W2Item',
      table: 'w2_items',
      attributes: {
        sku: { fillable: true },
        title: { fillable: true },
        price: { fillable: true },
      },
    } as any)

    sqlite.exec(`INSERT INTO w2_items (sku, title, price, created_at) VALUES ('a', 'Old', 1, '2020-01-01 00:00:00'), ('b', 'New', 2, '2099-01-01 00:00:00')`)

    // Unfiltered query (no WHERE) MUST throw instead of deleting entire table
    await expect(massPrunable(W2Item, { query: qb => qb })).rejects.toThrow(/refused unfiltered DELETE/)

    // Subquery with ORDER BY / LIMIT inside WHERE must NOT be truncated
    const deleted = await massPrunable(W2Item, {
      query: qb => qb.whereRaw(`id IN (SELECT id FROM w2_items WHERE price = ? ORDER BY id ASC LIMIT 1)`, [1]),
    })
    expect(deleted).toBe(1)
    const remaining = sqlite.query('SELECT sku FROM w2_items').all() as Array<{ sku: string }>
    expect(remaining.map(r => r.sku)).toEqual(['b'])
  })

  it('#73: truncated/corrupted enc: values enter decryptEnvelope and trigger malformed failure instead of returning raw ciphertext', async () => {
    process.env.APP_KEY = `base64:${Buffer.alloc(32, 7).toString('base64')}`
    if (config.database) {
      config.database.encryptedAttributes = {
        ...config.database.encryptedAttributes,
        throwOnDecryptFailure: true,
      }
    }

    // Legacy plaintext without enc: prefix passes through unchanged
    expect(await decryptValue('plain-legacy-text')).toBe('plain-legacy-text')
    expect(decryptValueInPlace('plain-legacy-text')).toBe('plain-legacy-text')

    // Truncated enc: payload MUST fail with EncryptedAttributeError('malformed'), NEVER return raw string
    await expect(decryptValue('enc:truncated', { model: 'User', attribute: 'ssn' })).rejects.toBeInstanceOf(EncryptedAttributeError)
    expect(() => decryptValueInPlace('enc:bad:parts', { model: 'User', attribute: 'ssn' })).toThrow(EncryptedAttributeError)
  })

  it('#76 & #77: optimistic lock applies casts & avoids duplicate updated_at; upsert chunks beyond 900 bind params', async () => {
    const W2OptUser = defineModel({
      name: 'W2OptUser',
      table: 'w2_users',
      traits: { useTimestamps: true, optimisticLocking: true },
      casts: { meta: 'json' },
      attributes: {
        name: { fillable: true },
        meta: { fillable: true },
        version: { fillable: true },
        updated_at: { fillable: true },
      },
    } as any)

    sqlite.exec(`INSERT INTO w2_users (name, meta, version, created_at, updated_at) VALUES ('LockUser', '{"a":1}', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`)
    const inst = await (W2OptUser as any).first()
    inst.meta = { a: 2, ok: true }
    await inst.saveAsync()

    const rawAfter = sqlite.query('SELECT meta, version FROM w2_users WHERE id = ?').get(inst.id) as { meta: string, version: number }
    expect(rawAfter.meta).toBe('{"a":2,"ok":true}')
    expect(rawAfter.version).toBe(2)

    // Static update with camelCase updatedAt must not emit duplicate updated_at column
    await (W2OptUser as any).update(inst.id, { name: 'LockUser2', updatedAt: '2026-05-05 12:00:00', version: 2 })
    const afterStatic = sqlite.query('SELECT name, version, updated_at FROM w2_users WHERE id = ?').get(inst.id) as { name: string, version: number, updated_at: string }
    expect(afterStatic.name).toBe('LockUser2')
    expect(afterStatic.version).toBe(3)
    expect(afterStatic.updated_at).toBe('2026-05-05 12:00:00')

    // Model.upsert() chunks >999 bind params without SQLite "too many SQL variables" error
    const W2Item = defineModel({
      name: 'W2ItemBulk',
      table: 'w2_items',
      attributes: {
        sku: { fillable: true },
        title: { fillable: true },
        price: { fillable: true },
      },
    } as any)
    // 400 rows * 3 cols = 1200 bind params (> SQLite's 999 limit)
    const bulkRows = Array.from({ length: 400 }, (_, i) => ({ sku: `sku-${i}`, title: `Item ${i}`, price: i }))
    const affected = await (W2Item as any).upsert(bulkRows, 'sku')
    expect(affected).toBe(400)
    const countRow = sqlite.query('SELECT COUNT(*) AS c FROM w2_items').get() as { c: number }
    expect(countRow.c).toBe(400)
  })

  it('#78: signed increment(-5) decrements instead of silently flipping to +5, and chunkById preserves SELECT clauses', async () => {
    const W2User = defineModel({
      name: 'W2UserInc',
      table: 'w2_users',
      attributes: {
        name: { fillable: true },
        balance: { fillable: true },
      },
    } as any)

    sqlite.exec(`INSERT INTO w2_users (name, balance) VALUES ('A', 100), ('B', 200), ('C', 300)`)

    // Query-builder increment with negative amount decrements
    await (W2User as any).where('name', 'A').increment('balance', -25)
    const balA = (sqlite.query(`SELECT balance FROM w2_users WHERE name = 'A'`).get() as { balance: number }).balance
    expect(balA).toBe(75)

    // Instance increment with negative amount decrements
    const userB = await (W2User as any).where('name', 'B').first()
    await userB.increment('balance', -40)
    const balB = (sqlite.query(`SELECT balance FROM w2_users WHERE name = 'B'`).get() as { balance: number }).balance
    expect(balB).toBe(160)

    // chunkById preserves explicit SELECT projection
    const seenNames: string[] = []
    await (W2User as any).select('id', 'name').chunkById(2, (chunk: any[]) => {
      for (const row of chunk) {
        seenNames.push(row.name)
        expect(row._attributes.balance).toBeUndefined()
      }
    })
    expect(seenNames).toEqual(['A', 'B', 'C'])
  })

  it('keyset paging keeps OR conditions together, so every row is visited once', async () => {
    const W2Member = defineModel({
      name: 'W2Member',
      table: 'w2_users',
      attributes: { name: { fillable: true }, role: { fillable: true }, balance: { fillable: true } },
    } as any) as any
    // The admins come first: the ungrouped clause returned them on every page.
    for (let i = 1; i <= 9; i++)
      sqlite.run('INSERT INTO w2_users (id, name, role, balance) VALUES (?, ?, ?, ?)', [i, `U${i}`, i <= 3 ? 'admin' : 'member', i === 9 ? 0 : 5])
    const matching = () => W2Member.where('role', 'admin').orWhere('balance', 5)
    const expected = [1, 2, 3, 4, 5, 6, 7, 8]

    const chunked: number[] = []
    expect(await matching().chunkById(2, (rows: any[]) => { chunked.push(...rows.map(row => row.id)) })).toBe(true)
    expect(chunked).toEqual(expected)

    const each: number[] = []
    await matching().eachById(3, (row: any) => { each.push(row.id) })
    expect(each).toEqual(expected)

    const lazy: number[] = []
    for await (const row of matching().lazyById(2)) lazy.push(row.id)
    expect(lazy).toEqual(expected)

    // An explicit projection takes the raw-SQL paging path.
    const projected: number[] = []
    await matching().select('id').chunkById(2, (rows: any[]) => { projected.push(...rows.map(row => row.id)) })
    expect(projected).toEqual(expected)
  })
})

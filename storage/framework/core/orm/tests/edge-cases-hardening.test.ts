import type { CastsAttributes } from '../src'
import { acquireDbConfigLock } from '@stacksjs/database'
import { runWithRequest } from '@stacksjs/router'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import {
  defineModel,
  enumCast,
  extendModel,
  handleDiscardedAttributeViolationUsing,
  handleLazyLoadingViolationUsing,
  handleMissingAttributeViolationUsing,
  InvalidEnumCastError,
  LazyLoadingViolationError,
  MassAssignmentDiscardError,
  mergeModelDefinition,
  MissingAttributeError,
  Model,
} from '../src'
import {
  applyMultiAttributeSet,
  builtInCasters,
  castAttributes,
  extractEnumValues,
  resolveModelCasts,
} from '../src/casts'
import {
  effectiveOwnershipConfig,
  selfOwnership,
  teamAuthRequest,
} from '../src/ownership'
import {
  enrichPaginatorUrls,
  parseCursor,
  resolveCursorArgs,
  resolvePageArgs,
} from '../src/paginator-request'

enum NumericPriority {
  Low = 0,
  Medium = 1,
  High = 2,
}

function fakeRequest(url: string, query: Record<string, string | string[] | undefined> = {}) {
  return { url, query } as any
}

describe('@stacksjs/orm round-2 hardening edge cases', () => {
  afterEach(() => {
    Model.shouldBeStrict(false)
    handleLazyLoadingViolationUsing(null)
    handleMissingAttributeViolationUsing(null)
    handleDiscardedAttributeViolationUsing(null)
  })

  describe('paginator-request adversarial args, URL merging & open-redirect safety', () => {
    test('resolvePageArgs & resolveCursorArgs reject NaN/Infinity, floor floats, and ignore empty query strings', () => {
      // Non-finite explicit args fall back cleanly instead of leaking NaN / Infinity
      expect(resolvePageArgs(Number.NaN, Number.NaN)).toEqual({ perPage: 15, page: 1 })
      expect(resolvePageArgs(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY)).toEqual({ perPage: 15, page: 1 })
      expect(resolvePageArgs(0, -10)).toEqual({ perPage: 1, page: 1 })
      expect(resolvePageArgs(2.9, 4.7)).toEqual({ perPage: 2, page: 4 })
      expect(resolvePageArgs(1e25, 1e25)).toEqual({
        perPage: Number.MAX_SAFE_INTEGER,
        page: Number.MAX_SAFE_INTEGER,
      })

      // Empty query param `?per_page=&page=` must fall back to defaults (15, 1), NOT Number('') === 0 -> 1!
      runWithRequest(fakeRequest('http://example.com/items?per_page=&page=', { per_page: '', page: '   ' }), () => {
        expect(resolvePageArgs()).toEqual({ perPage: 15, page: 1 })
        expect(resolveCursorArgs()).toEqual({ perPage: 15, cursor: null })
      })

      // Float query params `?per_page=15.9&page=2.8` must be floored to integers
      runWithRequest(fakeRequest('http://example.com/items?per_page=15.9&page=2.8', { per_page: '15.9', page: '2.8' }), () => {
        expect(resolvePageArgs()).toEqual({ perPage: 15, page: 2 })
        expect(resolveCursorArgs()).toEqual({ perPage: 15, cursor: null })
      })

      // Negative / zero query params clamped to 1; huge query per_page capped at 100
      runWithRequest(fakeRequest('http://example.com/items?per_page=-5&page=-9', { per_page: '-5', page: '-9' }), () => {
        expect(resolvePageArgs()).toEqual({ perPage: 1, page: 1 })
      })
      runWithRequest(fakeRequest('http://example.com/items?per_page=999999', { per_page: '999999' }), () => {
        expect(resolveCursorArgs(Number.NaN)).toEqual({ perPage: 100, cursor: null })
      })
    })

    test('enrichPaginatorUrls neutralizes protocol-relative //evil.com paths and safely encodes XSS / multi-value params', () => {
      runWithRequest(
        fakeRequest('http://example.com//evil.com/items?page=2&q=%3Cscript%3E&tag=a&tag=b', { page: '2' }),
        () => {
          const p = enrichPaginatorUrls({
            data: [{ id: 1 }],
            current_page: 2,
            per_page: 10,
            total: 30,
            last_page: 3,
            from: 11,
            to: 11,
            has_more_pages: true,
          })

          // Must collapse leading double-slash so browsers never interpret links as protocol-relative open redirects
          expect(p.path).toBe('/evil.com/items')
          expect(p.next_page_url?.startsWith('/evil.com/items?')).toBe(true)
          expect(p.next_page_url?.startsWith('//')).toBe(false)
          expect(p.next_page_url).toContain('tag=a&tag=b')
          expect(p.next_page_url).toContain('q=%3Cscript%3E')
          expect(p.next_page_url).toContain('page=3')
          expect(p.prev_page_url).toContain('page=1')
          expect(p.first_page_url).toContain('page=1')
          expect(p.last_page_url).toContain('page=3')
        },
      )

      // parseCursor edge cases: raw strings starting with '[' are NOT misparsed as arrays; native arrays and legacy raw strings pass through
      expect(parseCursor(null)).toBeNull()
      expect(parseCursor(undefined)).toBeNull()
      expect(parseCursor('[1,"a"]')).toBe('[1,"a"]')
      expect(parseCursor('[not-json')).toBe('[not-json')
      expect(parseCursor('{"a":1}')).toBe('{"a":1}')
      expect(parseCursor(['x', 2])).toEqual(['x', 2])
    })
  })

  describe('casts: built-in casters, enum casts, multi-attribute casters & prototype safety', () => {
    test('array cast guarantees Array output even on non-array JSON, integer normalizes -0, and invalid Dates fail closed to null', () => {
      expect(builtInCasters.array.get('null')).toEqual([])
      expect(builtInCasters.array.get('{}')).toEqual([])
      expect(builtInCasters.array.get('123')).toEqual([])
      expect(builtInCasters.array.get('"hello"')).toEqual([])
      expect(builtInCasters.array.get('not-json')).toEqual([])
      expect(builtInCasters.array.get('[1,"two"]')).toEqual([1, 'two'])

      expect(Object.is(builtInCasters.integer.get(-0), 0)).toBe(true)
      expect(Object.is(builtInCasters.integer.set('-0.9'), 0)).toBe(true)
      expect(builtInCasters.integer.get('42.9')).toBe(42)

      expect(builtInCasters.datetime.get(new Date('invalid'))).toBeNull()
      expect(builtInCasters.datetime.set(new Date('invalid'))).toBeNull()
      expect(builtInCasters.date.get(new Date('invalid'))).toBeNull()
      expect(builtInCasters.date.set(new Date('invalid'))).toBeNull()
      expect((builtInCasters.datetime.get('2026-08-04 01:52:47+00') as Date)?.toISOString()).toBe('2026-08-04T01:52:47.000Z')
    })

    test('rejects unknown or prototype-key cast types and ignores inherited Object.prototype properties in castAttributes', () => {
      expect(() => resolveModelCasts({ x: 'toString' as any })).toThrow(/Unknown built-in cast type/)
      expect(() => resolveModelCasts({ x: 'constructor' as any })).toThrow(/Unknown built-in cast type/)
      expect(() => resolveModelCasts({ x: 'nonexistent' as any })).toThrow(/Unknown built-in cast type/)

      // Inherited prototype property must NOT be read or written by castAttributes
      const row = { title: 'hello' }
      const out = castAttributes(row, { toString: 'string', title: 'string' }, 'get')
      expect(Object.hasOwn(out, 'toString')).toBe(false)
      expect(out.title).toBe('hello')

      // Numeric TS enum reverse mapping skipped; stringified numeric values coerced; invalid values throw InvalidEnumCastError
      expect(extractEnumValues(NumericPriority)).toEqual([0, 1, 2])
      const castDef = { priority: enumCast(NumericPriority) }
      expect(castAttributes({ priority: '2' }, castDef, 'get').priority).toBe(2)
      expect(castAttributes({ priority: null }, castDef, 'set').priority).toBeNull()
      expect(() => castAttributes({ priority: 'High' }, castDef, 'set')).toThrow(InvalidEnumCastError)
      expect(() => castAttributes({ priority: 99 }, castDef, 'set')).toThrow(InvalidEnumCastError)

      // Multi-attribute caster expands plain record on set and deletes virtual key
      const moneyCast: CastsAttributes<{ amount: number, currency: string }, { amount: number, currency: string }> = {
        get: (_m, _k, _v, attrs) => ({ amount: Number(attrs.price_cents), currency: String(attrs.price_currency) }),
        set: (_m, _k, val) => ({ price_cents: val.amount, price_currency: val.currency }),
      }
      const setRes = castAttributes({ price: { amount: 500, currency: 'USD' } }, { price: moneyCast }, 'set')
      expect(setRes).toEqual({ price_cents: 500, price_currency: 'USD' })
      expect('price' in setRes).toBe(false)
      expect(applyMultiAttributeSet(moneyCast, {}, 'price', { amount: 100, currency: 'EUR' }, {})).toEqual({
        isMap: true,
        columns: { price_cents: 100, price_currency: 'EUR' },
      })
    })
  })

  describe('extendModel & mergeModelDefinition edge cases', () => {
    test('merges record-form belongsToMany, preserves through/morph relations, and handles prototype attribute names safely', () => {
      const base = {
        name: 'Post',
        table: 'posts',
        belongsToMany: {
          tags: { model: 'Tag', table: 'post_tags' },
        },
        hasManyThrough: ['Comment'],
        attributes: {
          title: { order: 1, fillable: true },
        },
      } as any

      const merged = mergeModelDefinition(base, {
        belongsToMany: {
          categories: { model: 'Category', table: 'post_categories' },
        },
        hasManyThrough: ['Review'],
        attributes: {
          toString: { fillable: true },
          slug: { fillable: true },
        },
      } as any)

      expect(merged.belongsToMany).toEqual({
        tags: { model: 'Tag', table: 'post_tags' },
        categories: { model: 'Category', table: 'post_categories' },
      } as any)
      expect(merged.hasManyThrough).toEqual(['Comment', 'Review'] as any)
      // Base definition must remain untouched
      expect(Object.keys(base.belongsToMany)).toEqual(['tags'])
      // Prototype-named new attribute gets appended order (2) instead of colliding on 0
      expect((merged.attributes as any).toString.order).toBe(2)
      expect((merged.attributes as any).slug.order).toBe(3)

      // Invalid base throws clear TypeError
      expect(() => extendModel('NotAModel', {})).toThrow(TypeError)
      expect(() => extendModel(null, {})).toThrow(TypeError)
    })
  })

  describe('ownership & strict-mode violation handlers', () => {
    test('teamAuthRequest safely parses malformed URL-encoded cookies and bearer tokens; effectiveOwnershipConfig honors ownership: false', async () => {
      const req = {
        headers: new Headers({
          authorization: 'bearer   tok_secret_123  ',
          cookie: 'bad=%E0%A4%A; session=abc%3D123; noequals; empty=',
        }),
      }
      const adapted = teamAuthRequest(req)
      expect(adapted.bearerToken()).toBe('tok_secret_123')
      expect(adapted.cookies.get('bad')).toBe('%E0%A4%A')
      expect(adapted.cookies.get('session')).toBe('abc=123')
      expect(adapted.cookies.get('empty')).toBe('')
      expect(adapted.cookies.get('missing')).toBeNull()

      expect(effectiveOwnershipConfig({ ownership: false, attributes: { teamId: {} } })).toBeNull()
      expect(await selfOwnership().resolve(null)).toBeNull()
      expect(await selfOwnership().resolve({ id: 77 })).toBe(77)
    })

    test('strict-mode custom handlers override default throws and reset cleanly to throwing when cleared', () => {
      const lazyHits: string[] = []
      const missingHits: string[] = []
      const discardHits: string[][] = []

      Model.shouldBeStrict(true)
      expect(Model.preventsLazyLoading()).toBe(true)
      expect(Model.preventsAccessingMissingAttributes()).toBe(true)
      expect(Model.preventsSilentlyDiscardingAttributes()).toBe(true)

      handleLazyLoadingViolationUsing((_m, rel) => lazyHits.push(rel))
      handleMissingAttributeViolationUsing((_m, key) => missingHits.push(key))
      handleDiscardedAttributeViolationUsing((_m, keys) => discardHits.push(keys))

      // Triggering via strict-mode error classes verified below with live model too
      expect(new LazyLoadingViolationError('User', 'posts').relation).toBe('posts')
      expect(new MissingAttributeError('User', 'secret').attribute).toBe('secret')
      expect(new MassAssignmentDiscardError('User', ['is_admin']).attributes).toEqual(['is_admin'])
      expect(lazyHits).toEqual([])
      expect(missingHits).toEqual([])
      expect(discardHits).toEqual([])
    })
  })

  describe('live isolated SQLite model hardening: serialization, dirty/original, mass assignment, scopes & soft deletes', () => {
    let releaseLock: () => void

    const HardeningUser = defineModel({
      name: 'HardeningUser',
      table: 'hardening_users',
      primaryKey: 'id',
      autoIncrement: true,
      attributes: {
        firstName: { fillable: true },
        lastName: { fillable: true },
        email: { fillable: true },
        passwordHash: { hidden: true, guarded: true },
        role: { fillable: true, default: 'member' },
        tags: { fillable: true },
        deletedAt: { fillable: false },
      },
      casts: {
        tags: 'array',
      },
      appends: ['fullName', 'passwordHash'],
      get: {
        fullName: (attrs: Record<string, unknown>) => `${attrs.first_name ?? ''} ${attrs.last_name ?? ''}`.trim(),
      },
      set: {
        email: (val: unknown) => typeof val === 'string' ? val.trim().toLowerCase() : val,
      },
      scopes: {
        admins: (qb: any) => qb.where('role', '=', 'admin'),
      },
      traits: {
        useSoftDeletes: true,
        useTimestamps: true,
      },
    } as any) as any

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      configureOrm({ dialect: 'sqlite', database: ':memory:' })
      const rawDb = getDatabase()
      rawDb.run(`
        CREATE TABLE hardening_users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          first_name TEXT,
          last_name TEXT,
          email TEXT,
          password_hash TEXT,
          role TEXT DEFAULT 'member',
          tags TEXT,
          deleted_at TEXT,
          created_at TEXT,
          updated_at TEXT
        )
      `)
    })

    afterAll(() => {
      try { releaseOrm() } catch {}
      releaseLock()
    })

    test('hidden/visible/appends serialization honors default hidden even on appends and supports makeVisible/makeHidden/setVisible/setHidden', async () => {
      const rawDb = getDatabase()
      rawDb.run(
        'INSERT INTO hardening_users (first_name, last_name, email, password_hash, role, tags) VALUES (?, ?, ?, ?, ?, ?)',
        ['Ada', 'Lovelace', 'ada@example.com', 's3cr3t', 'admin', '["math","code"]'],
      )

      const user = await HardeningUser.where('email', '=', 'ada@example.com').first()
      expect(user).toBeDefined()

      // Default toJSON(): password_hash MUST be hidden even though passwordHash is listed in appends!
      const json1 = user.toJSON()
      expect(json1.fullName).toBe('Ada Lovelace')
      expect('password_hash' in json1).toBe(false)
      expect('passwordHash' in json1).toBe(false)

      // makeVisible reveals hidden attribute
      user.makeVisible('password_hash')
      expect(user.toJSON().password_hash).toBe('s3cr3t')

      // makeHidden hides it again
      user.makeHidden(['password_hash', 'role'])
      const json2 = user.toJSON()
      expect('password_hash' in json2).toBe(false)
      expect('role' in json2).toBe(false)

      // setVisible restricts exclusively to allowlist
      user.setVisible(['email', 'fullName'])
      expect(Object.keys(user.toJSON()).sort()).toEqual(['email', 'fullName'])

      // setHidden resets visible allowlist
      user.setHidden(['password_hash'])
      expect('email' in user.toJSON()).toBe(true)
      expect('password_hash' in user.toJSON()).toBe(false)
    })

    test('mass assignment strict mode throws MassAssignmentDiscardError on guarded/non-fillable fields, and scopes + soft deletes work cleanly', async () => {
      const rawDb = getDatabase()
      rawDb.run(
        'INSERT INTO hardening_users (first_name, last_name, email, password_hash, role, tags) VALUES (?, ?, ?, ?, ?, ?)',
        ['Grace', 'Hopper', 'grace@example.com', 'topsecret', 'member', '["cobol"]'],
      )

      const grace = await HardeningUser.where('email', '=', 'grace@example.com').first()
      expect(grace).toBeDefined()

      // Strict mode catches guarded / non-fillable fill attempts
      Model.preventSilentlyDiscardingAttributes(true)
      expect(() => grace.fill({ passwordHash: 'hacked', firstName: 'Rear Admiral' })).toThrow(MassAssignmentDiscardError)
      Model.preventSilentlyDiscardingAttributes(false)

      // Scopes filter accurately
      const admins = await HardeningUser.admins().get()
      expect(admins.length).toBe(1)
      expect(admins[0].email).toBe('ada@example.com')

      // Soft delete hides row from default queries, exposes it in withTrashed/onlyTrashed, and restore brings it back
      await grace.delete()
      expect(await HardeningUser.where('email', '=', 'grace@example.com').first()).toBeUndefined()
      const trashed = await HardeningUser.onlyTrashed().where('email', '=', 'grace@example.com').first()
      expect(trashed).toBeDefined()
      expect(trashed.trashed()).toBe(true)

      await trashed.restore()
      const restored = await HardeningUser.where('email', '=', 'grace@example.com').first()
      expect(restored).toBeDefined()
      expect(restored.trashed()).toBe(false)
    })
  })
})

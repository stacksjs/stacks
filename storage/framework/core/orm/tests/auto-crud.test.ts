/**
 * Auto-CRUD write-path helpers (stacksjs/stacks#1949).
 *
 * Two coupled defects on the `useApi` write path:
 *   1. `store`/`update`/`destroy` routes registered with NO middleware
 *      unless the model opted in via `useApi.middleware` — a bare
 *      `useApi: true` exposed anonymous POST/PUT/PATCH/DELETE.
 *   2. Fillable attribute keys flowed verbatim (camelCase) into
 *      `insertInto(table).values(...)` while the migration drivers
 *      snake_case those same attribute names into column names — any write
 *      containing a multi-word attribute (Coupon's `discountType`,
 *      `isActive`) targeted a nonexistent column and 500'd.
 *
 * These tests lock in the extracted helpers:
 *   - toSnakeCase/toSnakeCaseKeys produce exactly what the migration
 *     drivers generate as column names (parity with @stacksjs/strings
 *     snakeCase, the function sqlite/mysql/postgres drivers use)
 *   - filterFillable accepts both attribute and column spellings,
 *     keyed back to attribute names
 *   - dropHiddenInputs strips BOTH spellings of hidden attributes
 *   - stripHidden strips BOTH spellings on the response side, so a
 *     camelCase hidden attribute can't leak via its snake column key
 *   - resolveApiMiddleware defaults mutating routes to ['auth'] unless
 *     `middleware` is explicitly declared (explicit `[]` = opt-out)
 */
import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { snakeCase } from '@stacksjs/strings'
import { API_ABILITIES, apiBasePath, applyCasts, applySorting, buildIndexMeta, buildIndexPaginator, buildReadColumnMap, dashboardRoleMiddleware, describeContradictoryRoleGates, describeUnscopedMutatingModels, dropHiddenInputs, filterFillable, findShadowingRoute, getWritableFields, indexRouteShapes, INDEX_DEFAULT_PER_PAGE, INDEX_MAX_PER_PAGE, isNotNullViolation, isUniqueViolation, mapWriteError, modelUsesSoftDeletes, normalizeValidationValue, POLICY_ABILITY, policyDecision, resolveAbilityMiddleware, resolveApiMiddleware, resolveIndexPageArgs, resolveRowScopingPolicy, routeShape, routeShapeKey, stampOwnership, stripHidden, teamOwnershipField, toSnakeCase, toSnakeCaseKeys } from '../src/auto-crud'
import { toPaginator } from '../src/paginator'

describe('toSnakeCaseKeys (write-path column mapping)', () => {
  it('maps camelCase attribute keys to snake_case column keys', () => {
    expect(toSnakeCaseKeys({ isActive: 1, discountType: 'percentage', imageUrl: 'x.png' }))
      .toEqual({ is_active: 1, discount_type: 'percentage', image_url: 'x.png' })
  })

  it('is idempotent on already-snake keys', () => {
    const snake = { is_active: 1, discount_type: 'fixed' }
    expect(toSnakeCaseKeys(snake)).toEqual(snake)
    expect(toSnakeCaseKeys(toSnakeCaseKeys({ isActive: 1 }))).toEqual({ is_active: 1 })
  })

  it('passes system/timestamp/FK columns through unchanged', () => {
    const data = { created_at: 'a', updated_at: 'b', host_profile_id: 7 }
    expect(toSnakeCaseKeys(data)).toEqual(data)
  })

  it('preserves values untouched (only keys are mapped)', () => {
    const payload = { discountValue: 25.5, metaJson: { nested: true } }
    const out = toSnakeCaseKeys(payload)
    expect(out.discount_value).toBe(25.5)
    expect(out.meta_json).toBe(payload.metaJson)
  })
})

describe('toSnakeCase migration-driver parity', () => {
  // The migration drivers (database/src/drivers/{sqlite,mysql,postgres}.ts)
  // derive column names via @stacksjs/strings snakeCase. The write path must
  // produce byte-identical keys or INSERT/UPDATE targets a ghost column.
  const attributeNames = [
    'isActive',
    'discountType',
    'discountValue',
    'imageUrl',
    'practiceArea',
    'usageCount',
    'APIKey',
    'address2',
    'created_at',
  ]

  for (const name of attributeNames) {
    it(`'${name}' matches @stacksjs/strings snakeCase`, () => {
      expect(toSnakeCase(name)).toBe(snakeCase(name))
    })
  }
})

describe('automatic team ownership', () => {
  it('detects Team belongsTo relations and explicit team attributes', () => {
    expect(teamOwnershipField({ belongsTo: ['Team'] })).toBe('team_id')
    expect(teamOwnershipField({ attributes: { teamId: {} } })).toBe('team_id')
    expect(teamOwnershipField({ belongsTo: ['User'] })).toBeNull()
  })

  it('replaces client-supplied team ownership with the trusted active team', () => {
    expect(stampOwnership({ teamId: 999, name: 'Launch' }, 'team_id', 42)).toEqual({
      data: { name: 'Launch', team_id: 42 },
    })
  })

  it('rejects unavailable parent ownership values', () => {
    expect(stampOwnership({ siteId: 99 }, 'site_id', [4, 5]).error).toContain('not available')
    expect(stampOwnership({}, 'site_id', [4, 5]).error).toContain('required')
  })
})

describe('versioned API base paths', () => {
  it('keeps the legacy path when no prefix is configured', () => {
    expect(apiBasePath('contacts')).toBe('/api/contacts')
  })

  it('normalizes a version prefix without double slashes', () => {
    expect(apiBasePath('/contacts', '/v1/')).toBe('/api/v1/contacts')
  })
})

describe('filterFillable (dual-spelling input)', () => {
  const fillable = ['discountType', 'isActive', 'code']

  it('accepts the attribute-name spelling', () => {
    expect(filterFillable({ discountType: 'percentage', code: 'SAVE10' }, fillable))
      .toEqual({ discountType: 'percentage', code: 'SAVE10' })
  })

  it('accepts the snake_case column spelling, keyed back to the attribute name', () => {
    // GET responses expose snake_case columns — read-modify-write round-trips
    // submit them back in that spelling.
    expect(filterFillable({ discount_type: 'fixed', is_active: true }, fillable))
      .toEqual({ discountType: 'fixed', isActive: true })
  })

  it('prefers the attribute spelling when both are present', () => {
    expect(filterFillable({ discountType: 'a', discount_type: 'b' }, fillable))
      .toEqual({ discountType: 'a' })
  })

  it('drops non-fillable keys in both spellings', () => {
    expect(filterFillable({ usageCount: 99, usage_count: 99, id: 1 }, fillable)).toEqual({})
  })

  it('is unchanged for snake-declared attributes', () => {
    expect(filterFillable({ code: 'X', extra: 'no' }, ['code'])).toEqual({ code: 'X' })
  })

  it('returns {} for empty body or no fillable fields', () => {
    expect(filterFillable(null, fillable)).toEqual({})
    expect(filterFillable({ code: 'X' }, [])).toEqual({})
  })
})

describe('normalizeValidationValue (JSON date boundary)', () => {
  const dateRule = { name: 'date' }

  it('converts a valid ISO calendar date to a Date for schema validation', () => {
    const result = normalizeValidationValue(dateRule, '2026-08-01')
    expect(result).toBeInstanceOf(Date)
    expect((result as Date).toISOString()).toBe('2026-08-01T00:00:00.000Z')
  })

  it('leaves impossible and non-ISO dates invalid', () => {
    expect(normalizeValidationValue(dateRule, '2026-02-30')).toBe('2026-02-30')
    expect(normalizeValidationValue(dateRule, 'August 1, 2026')).toBe('August 1, 2026')
  })

  it('does not alter existing Date instances or unrelated validators', () => {
    const date = new Date('2026-08-01T00:00:00.000Z')
    expect(normalizeValidationValue(dateRule, date)).toBe(date)
    expect(normalizeValidationValue({ name: 'string' }, '2026-08-01')).toBe('2026-08-01')
  })
})

describe('modelUsesSoftDeletes', () => {
  it('reads both spellings of the trait, so ?include= hides trashed rows of a softDeletable model', () => {
    expect(modelUsesSoftDeletes({ traits: { useSoftDeletes: true } })).toBe(true)
    expect(modelUsesSoftDeletes({ traits: { softDeletable: true } })).toBe(true)
    expect(modelUsesSoftDeletes({ traits: {} })).toBe(false)
    expect(modelUsesSoftDeletes(undefined)).toBe(false)
  })
})

describe('getWritableFields (model attributes and belongsTo keys)', () => {
  it('adds the generated foreign-key attribute for every declared belongsTo relation', () => {
    expect(getWritableFields({
      attributes: {
        name: { fillable: true },
        internalNote: { fillable: false },
      },
      belongsTo: ['Product', 'BoardColumn'],
    })).toEqual(['name', 'productId', 'boardColumnId'])
  })

  it('deduplicates an explicitly declared relation field', () => {
    expect(getWritableFields({
      attributes: {
        productId: { fillable: true },
      },
      belongsTo: ['Product'],
    })).toEqual(['productId'])
  })

  it('reads a relation written as an object, with its declared foreign key', () => {
    expect(getWritableFields({
      belongsTo: [{ model: 'Board', onDelete: 'cascade' }, { model: 'User', foreignKey: 'owner_id' }],
    })).toEqual(['boardId', 'ownerId'])
  })

  it('leaves out a foreign key the model guards, as Model.create does', () => {
    expect(getWritableFields({
      attributes: { title: { fillable: true }, accountId: { guarded: true } },
      belongsTo: ['Account', 'Board'],
    })).toEqual(['title', 'boardId'])
    expect(getWritableFields({
      attributes: { account_id: { guarded: true } },
      belongsTo: ['Account'],
    })).toEqual([])
  })

  it('ignores malformed relation declarations and missing models', () => {
    expect(getWritableFields({ belongsTo: ['', null, { name: 'Customer' }] })).toEqual([])
    expect(getWritableFields(undefined)).toEqual([])
  })
})

describe('dropHiddenInputs (dual-spelling stripping)', () => {
  it('removes BOTH spellings of a camelCase hidden attribute', () => {
    const body = { paymentIntentId: 'pi_1', payment_intent_id: 'pi_2', amount: 10 }
    expect(dropHiddenInputs(body, ['paymentIntentId'])).toEqual({ amount: 10 })
  })

  it('removes snake-declared hidden attributes', () => {
    expect(dropHiddenInputs({ password: 'x', name: 'a' }, ['password'])).toEqual({ name: 'a' })
  })

  it('is a no-op with no hidden fields and does not mutate the input', () => {
    const body = { a: 1 }
    expect(dropHiddenInputs(body, [])).toBe(body)
    const withHidden = { secretKey: 's', a: 1 }
    dropHiddenInputs(withHidden, ['secretKey'])
    expect(withHidden.secretKey).toBe('s')
  })
})

describe('stripHidden (dual-spelling response stripping)', () => {
  it('removes a camelCase hidden attribute arriving under its snake column key', () => {
    // DB rows come back snake-keyed — pre-fix, Transaction's hidden
    // `paymentDetails` leaked as `payment_details` on public reads.
    const row = { id: 1, amount: 100, payment_details: { last4: '4242', brand: 'visa' } }
    expect(stripHidden(row, ['paymentDetails'])).toEqual({ id: 1, amount: 100 })
  })

  it('removes BOTH spellings when both are present', () => {
    const row = { paymentDetails: 'a', payment_details: 'b', amount: 10 }
    expect(stripHidden(row, ['paymentDetails'])).toEqual({ amount: 10 })
  })

  it('removes snake-declared hidden attributes', () => {
    expect(stripHidden({ password: 'x', name: 'a' }, ['password'])).toEqual({ name: 'a' })
  })

  it('is a no-op with no hidden fields or no record, and does not mutate the input', () => {
    const row = { a: 1 }
    expect(stripHidden(row, [])).toBe(row)
    expect(stripHidden(null, ['secretKey'])).toBeNull()
    const withHidden = { secretKey: 's', secret_key: 's2', a: 1 }
    stripHidden(withHidden, ['secretKey'])
    expect(withHidden.secretKey).toBe('s')
    expect(withHidden.secret_key).toBe('s2')
  })
})

describe('buildReadColumnMap (read-path sort/filter allowlist)', () => {
  const attributes = {
    discountType: { fillable: true },
    code: { fillable: true },
    paymentDetails: { hidden: true },
    two_factor_secret: { hidden: true },
  }
  const hidden = ['paymentDetails', 'two_factor_secret']

  it('resolves BOTH spellings of a camelCase attribute to the snake column', () => {
    const map = buildReadColumnMap(attributes, hidden)
    expect(map.get('discountType')).toBe('discount_type')
    expect(map.get('discount_type')).toBe('discount_type')
  })

  it('keeps snake-declared attributes under their single spelling', () => {
    const map = buildReadColumnMap(attributes, hidden)
    expect(map.get('code')).toBe('code')
  })

  it('includes system columns', () => {
    const map = buildReadColumnMap(attributes, hidden)
    for (const col of ['id', 'uuid', 'created_at', 'updated_at', 'deleted_at'])
      expect(map.get(col)).toBe(col)
  })

  it('excludes hidden attributes under BOTH spellings', () => {
    const map = buildReadColumnMap(attributes, hidden)
    expect(map.has('paymentDetails')).toBe(false)
    expect(map.has('payment_details')).toBe(false)
    expect(map.has('two_factor_secret')).toBe(false)
  })

  it('does not contain unknown names', () => {
    const map = buildReadColumnMap(attributes, hidden)
    expect(map.has('nope')).toBe(false)
    expect(map.has('password_reset_token')).toBe(false)
  })

  it('tolerates a missing attributes object (system columns only)', () => {
    const map = buildReadColumnMap(undefined, [])
    expect(map.get('id')).toBe('id')
    expect(map.size).toBe(5)
  })

  it('includes belongsTo foreign keys under both spellings', () => {
    // The relation creates `order_id` with no matching attribute; filtering a
    // child listing by its parent is the most common read there is.
    const map = buildReadColumnMap(attributes, hidden, ['Order', { model: 'Product' }])
    expect(map.get('order_id')).toBe('order_id')
    expect(map.get('orderId')).toBe('order_id')
    expect(map.get('product_id')).toBe('product_id')
    expect(map.get('productId')).toBe('product_id')
  })

  it('uses a declared foreign key name', () => {
    const map = buildReadColumnMap({}, [], [{ model: 'User', foreignKey: 'author_id' }])
    expect(map.get('author_id')).toBe('author_id')
    expect(map.get('authorId')).toBe('author_id')
    expect(map.has('user_id')).toBe(false)
  })

  it('still lets hidden win over a foreign key', () => {
    const map = buildReadColumnMap({}, ['owner_id'], [{ model: 'User', foreignKey: 'owner_id' }])
    expect(map.has('owner_id')).toBe(false)
    expect(map.has('ownerId')).toBe(false)
  })
})

describe('applySorting (allowlist + camel→snake mapping)', () => {
  const columns = buildReadColumnMap(
    { discountType: {}, createdAt: {}, name: {}, paymentDetails: { hidden: true } },
    ['paymentDetails'],
  )

  function recordingQuery() {
    const calls: Array<[string, string]> = []
    const q: any = {
      orderBy(col: string, dir: string) {
        calls.push([col, dir])
        return q
      },
    }
    return { q, calls }
  }

  it('maps camelCase tokens to snake columns with direction', () => {
    // Pre-fix headline bug: `?sort=discountType` passed the allowlist but
    // ordered by the ghost column `discountType` (500), while the REAL
    // column spelling `discount_type` was rejected by the allowlist.
    const { q, calls } = recordingQuery()
    applySorting(q, 'discountType,-createdAt', columns)
    expect(calls).toEqual([['discount_type', 'asc'], ['created_at', 'desc']])
  })

  it('accepts the snake column spelling directly', () => {
    const { q, calls } = recordingQuery()
    applySorting(q, 'discount_type', columns)
    expect(calls).toEqual([['discount_type', 'asc']])
  })

  it('skips unknown attributes', () => {
    const { q, calls } = recordingQuery()
    applySorting(q, 'nope,-alsonope', columns)
    expect(calls).toEqual([])
  })

  it('skips hidden attributes under BOTH spellings (enumeration oracle stays closed)', () => {
    const { q, calls } = recordingQuery()
    applySorting(q, 'paymentDetails,-payment_details', columns)
    expect(calls).toEqual([])
  })

  it('skips non-word tokens', () => {
    const { q, calls } = recordingQuery()
    applySorting(q, 'name;drop table users,(name),na me', columns)
    expect(calls).toEqual([])
  })

  it('returns the query untouched for a null sort param', () => {
    const { q, calls } = recordingQuery()
    expect(applySorting(q, null, columns)).toBe(q)
    expect(calls).toEqual([])
  })
})

describe('applyCasts (dual-spelling read/write casts)', () => {
  it('get-direction applies a camel-keyed cast to a snake-keyed DB row', () => {
    // Pre-fix headline bug: cast declared `instantBook: 'boolean'` never
    // matched the row key `instant_book`, leaking raw SQLite "1" to clients.
    expect(applyCasts({ instant_book: '1' }, { instantBook: 'boolean' }, 'get'))
      .toEqual({ instant_book: true })
    expect(applyCasts({ instant_book: '0' }, { instantBook: 'boolean' }, 'get'))
      .toEqual({ instant_book: false })
  })

  it('get-direction still applies a snake-keyed cast to a snake row', () => {
    expect(applyCasts({ is_active: 1 }, { is_active: 'boolean' }, 'get'))
      .toEqual({ is_active: true })
  })

  it('set-direction on an attribute-keyed payload is unchanged (write-path regression guard)', () => {
    expect(applyCasts({ instantBook: true }, { instantBook: 'boolean' }, 'set'))
      .toEqual({ instantBook: 1 })
  })

  it('set-direction also matches a snake-keyed payload key', () => {
    expect(applyCasts({ instant_book: true }, { instantBook: 'boolean' }, 'set'))
      .toEqual({ instant_book: 1 })
  })

  it('leaves records without the cast key untouched', () => {
    expect(applyCasts({ name: 'x' }, { instantBook: 'boolean' }, 'get')).toEqual({ name: 'x' })
  })

  it('is a no-op for empty casts or nullish records, and does not mutate the input', () => {
    const row = { instant_book: '1' }
    expect(applyCasts(row, {}, 'get')).toBe(row)
    expect(applyCasts(null, { instantBook: 'boolean' }, 'get')).toBeNull()
    applyCasts(row, { instantBook: 'boolean' }, 'get')
    expect(row.instant_book).toBe('1')
  })

  it('casts like the ORM: a null boolean stays null and a json string is encoded', () => {
    // A PATCH could not clear a nullable flag: null was written as 0.
    expect(applyCasts({ isFeatured: null }, { isFeatured: 'boolean' }, 'set')).toEqual({ isFeatured: null })
    expect(applyCasts({ is_featured: null }, { isFeatured: 'boolean' }, 'get')).toEqual({ is_featured: null })
    // A plain string went to a json column unencoded, and read back as null.
    expect(applyCasts({ meta: 'hello' }, { meta: 'json' }, 'set')).toEqual({ meta: '"hello"' })
    // A column that is not JSON still reads back as the string it holds.
    expect(applyCasts({ meta: 'not json' }, { meta: 'json' }, 'get')).toEqual({ meta: 'not json' })
  })

  it('supports custom { get, set } cast objects under both spellings', () => {
    const upper = { get: (v: unknown) => String(v).toUpperCase(), set: (v: unknown) => String(v).toLowerCase() }
    expect(applyCasts({ promo_code: 'abc' }, { promoCode: upper }, 'get')).toEqual({ promo_code: 'ABC' })
    expect(applyCasts({ promoCode: 'ABC' }, { promoCode: upper }, 'set')).toEqual({ promoCode: 'abc' })
  })
})

describe('resolveApiMiddleware (secure-by-default reads AND writes)', () => {
  // #1949 secured writes and left reads public for catalog tables. That cost
  // landed on models that are not catalogs: a model opting into the trait
  // without declaring middleware published `GET /api/users` to anyone
  // (stacksjs/stacks#2224). Reads now default to `auth` as well.
  it('bare `useApi: true` → auth on BOTH sides', () => {
    expect(resolveApiMiddleware(true)).toEqual({ read: ['auth'], write: ['auth'], declared: false })
  })

  it('default Coupon shape `{ uri }` (no middleware key) → auth on both sides', () => {
    expect(resolveApiMiddleware({ uri: 'coupons' })).toEqual({ read: ['auth'], write: ['auth'], declared: false })
  })

  it('explicit `middleware: ["auth"]` applies to both reads and writes', () => {
    expect(resolveApiMiddleware({ middleware: ['auth'] })).toEqual({ read: ['auth'], write: ['auth'], declared: true })
  })

  it('string shorthand `middleware: "throttle"` applies to both', () => {
    expect(resolveApiMiddleware({ middleware: 'throttle' })).toEqual({ read: ['throttle'], write: ['throttle'], declared: true })
  })

  it('explicit `middleware: []` is an honored opt-out (declared=true)', () => {
    expect(resolveApiMiddleware({ middleware: [] })).toEqual({ read: [], write: [], declared: true })
  })

  it('filters non-string/empty entries from declared lists', () => {
    expect(resolveApiMiddleware({ middleware: ['auth', '', 42 as any, null as any] }))
      .toEqual({ read: ['auth'], write: ['auth'], declared: true })
  })

  describe('split `middleware: { read, write }`', () => {
    // Without this form the secure default makes the commonest real shape —
    // public catalog reads, authenticated writes — inexpressible: flat
    // `middleware: []` is the only way to open reads and it opens writes too.
    it('expresses public reads with guarded writes', () => {
      expect(resolveApiMiddleware({ middleware: { read: [], write: ['auth'] } }))
        .toEqual({ read: [], write: ['auth'], declared: true })
    })

    it('carries independent lists per side', () => {
      expect(resolveApiMiddleware({ middleware: { read: ['throttle'], write: ['auth', 'throttle'] } }))
        .toEqual({ read: ['throttle'], write: ['auth', 'throttle'], declared: true })
    })

    it('an OMITTED side falls back to auth, not to public', () => {
      // `{ write: [...] }` must not quietly reopen reads — the whole point of
      // the change is that silence never means public.
      expect(resolveApiMiddleware({ middleware: { write: ['auth'] } }))
        .toEqual({ read: ['auth'], write: ['auth'], declared: true })
      expect(resolveApiMiddleware({ middleware: { read: [] } }))
        .toEqual({ read: [], write: ['auth'], declared: true })
    })

    it('accepts the string shorthand per side', () => {
      expect(resolveApiMiddleware({ middleware: { read: 'throttle', write: 'auth' } }))
        .toEqual({ read: ['throttle'], write: ['auth'], declared: true })
    })

    it('filters junk entries per side', () => {
      expect(resolveApiMiddleware({ middleware: { read: ['', null as any], write: ['auth', 42 as any] } }))
        .toEqual({ read: [], write: ['auth'], declared: true })
    })
  })
})

describe('routeShape (user routes win regardless of parameter NAME) (#2224)', () => {
  // The "user routes win" guard compared paths literally, so an app declaring
  // `/api/sites/{siteId}` did not suppress the ORM's `/api/sites/{id}`: both
  // registered, and the ORM copy carried none of the app's authorization.
  it('treats differently-named parameters as the same route', () => {
    expect(routeShape('/api/sites/{siteId}')).toBe(routeShape('/api/sites/{id}'))
  })

  it('matches the colon spelling the router also accepts', () => {
    expect(routeShape('/api/sites/:siteId')).toBe(routeShape('/api/sites/{id}'))
  })

  it('keeps genuinely different paths distinct', () => {
    expect(routeShape('/api/sites/{id}')).not.toBe(routeShape('/api/users/{id}'))
    expect(routeShape('/api/sites/{id}')).not.toBe(routeShape('/api/sites'))
    // Same segment count, different literal — must not collapse.
    expect(routeShape('/api/sites/active')).not.toBe(routeShape('/api/sites/{id}'))
  })

  it('normalizes every parameter in a multi-parameter path', () => {
    expect(routeShape('/api/sites/{siteId}/pages/{pageId}'))
      .toBe(routeShape('/api/sites/{id}/pages/{pageId2}'))
  })

  it('leaves a path with no parameters untouched', () => {
    expect(routeShape('/api/sites')).toBe('/api/sites')
  })
})

// ─── isUniqueViolation (shared write-error predicate, #1957) ──────────
//
// Moved here from @stacksjs/auth so every framework write path can reach
// it. Mirrors auth/tests/rbac-store-bqb.test.ts's matrix so the behaviour
// stays byte-identical for register()'s 409 (which re-exports this).
describe('isUniqueViolation', () => {
  it('is true for the dialect-specific duplicate shapes', () => {
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true)
    // The generic code is also a CHECK or FOREIGN KEY refusal: only the unique one counts.
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT', message: 'UNIQUE constraint failed: users.email' })).toBe(true)
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT', message: 'CHECK constraint failed: age' })).toBe(false)
    expect(isUniqueViolation({ errno: 1062 })).toBe(true)
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
  })

  it('is true for unique/duplicate message-text fallbacks', () => {
    expect(isUniqueViolation({ message: 'UNIQUE constraint failed: users.email' })).toBe(true)
    expect(isUniqueViolation({ message: 'Duplicate entry for key users.email' })).toBe(true)
  })

  it('is false for anything else', () => {
    expect(isUniqueViolation({ code: 'ECONNRESET', message: 'connection lost' })).toBe(false)
    expect(isUniqueViolation(new Error('syntax error near "INSERT"'))).toBe(false)
    expect(isUniqueViolation({})).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
  })

  it('fires on the real bun:sqlite unique-violation shape', () => {
    const db = new Database(':memory:')
    db.run('CREATE TABLE cars (id INTEGER PRIMARY KEY, email TEXT)')
    db.run('CREATE UNIQUE INDEX cars_email_unique ON cars (email)')
    db.run(`INSERT INTO cars (email) VALUES ('a@b.com')`)

    let caught: unknown
    try {
      db.run(`INSERT INTO cars (email) VALUES ('a@b.com')`)
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect(isUniqueViolation(caught)).toBe(true)

    // A non-unique driver error (missing table) must NOT classify as a duplicate.
    let other: unknown
    try {
      db.run('INSERT INTO nope (x) VALUES (1)')
    }
    catch (err) {
      other = err
    }
    expect(other).toBeDefined()
    expect(isUniqueViolation(other)).toBe(false)
  })
})

// ─── mapWriteError (auto-CRUD store/update classification, #1957) ─────
describe('mapWriteError', () => {
  it('maps a duplicate create to 409 with a clean message (no driver text)', () => {
    const { status, body } = mapWriteError({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: cars.email' }, 'Car', 'create')
    expect(status).toBe(409)
    expect(body).toEqual({ error: 'Car already exists' })
    // The raw driver text (column name) must not leak.
    expect(JSON.stringify(body)).not.toContain('UNIQUE constraint failed')
  })

  it('maps a duplicate update to 409', () => {
    const { status, body } = mapWriteError({ errno: 1062 }, 'Car', 'update')
    expect(status).toBe(409)
    expect(body).toEqual({ error: 'Car already exists' })
  })

  it('maps a missing required value to 422 on every driver, without driver text', () => {
    for (const driverError of [
      { code: 'SQLITE_CONSTRAINT_NOTNULL', message: 'NOT NULL constraint failed: cars.email' },
      { errno: 1048, message: "Column 'email' cannot be null" },
      { errno: 1364, message: "Field 'email' doesn't have a default value" },
      { code: '23502', message: 'null value in column "email" violates not-null constraint' },
    ]) {
      const { status, body } = mapWriteError(driverError, 'Car', 'create')
      expect(status).toBe(422)
      expect(body).toEqual({ error: 'Car is missing a required value' })
      expect(JSON.stringify(body)).not.toContain('email')
    }
  })

  it('does not mistake a missing value in a column called unique_id for a duplicate', () => {
    const { status } = mapWriteError({ message: 'NOT NULL constraint failed: cars.unique_id' }, 'Car', 'create')
    expect(status).toBe(422)
  })

  it('still maps duplicates to 409 and other failures to 500', () => {
    expect(mapWriteError({ code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: cars.email' }, 'Car', 'create').status).toBe(409)
    expect(mapWriteError(new Error('database is locked'), 'Car', 'create').status).toBe(500)
    expect(isNotNullViolation(new Error('database is locked'))).toBe(false)
    expect(isNotNullViolation(undefined)).toBe(false)
  })

  it('passes an HttpError-like through with its status, message and details', () => {
    const err = Object.assign(new Error('Validation failed'), { status: 422, details: { email: ['required'] } })
    const { status, body } = mapWriteError(err, 'Car', 'create')
    expect(status).toBe(422)
    expect(body).toEqual({ error: 'Validation failed', details: { email: ['required'] } })
  })

  it('passes a 413 HttpError-like through without details when none set', () => {
    const err = Object.assign(new Error('Payload Too Large'), { status: 413 })
    const { status, body } = mapWriteError(err, 'Car', 'create')
    expect(status).toBe(413)
    expect(body).toEqual({ error: 'Payload Too Large' })
  })

  it('maps a non-unique DB error to 500 with the detail preserved', () => {
    const { status, body } = mapWriteError(new Error('database is locked'), 'Car', 'create')
    expect(status).toBe(500)
    expect(body.error).toBe('Failed to create Car')
    expect(String(body.detail)).toContain('database is locked')
  })

  it('does not treat a plain Error carrying an out-of-range status as HttpError-like', () => {
    // status 200 is not 400-599 — falls through to the 500 branch.
    const err = Object.assign(new Error('weird'), { status: 200 })
    const { status } = mapWriteError(err, 'Car', 'update')
    expect(status).toBe(500)
  })
})

describe('resolveIndexPageArgs (index ?page / ?per_page clamping)', () => {
  const args = (qs: string) => resolveIndexPageArgs(new URLSearchParams(qs))

  it('defaults to page 1 and per_page 15 (matches Model.paginate)', () => {
    expect(INDEX_DEFAULT_PER_PAGE).toBe(15)
    const { page, perPage, offset } = args('')
    expect(page).toBe(1)
    expect(perPage).toBe(15)
    expect(offset).toBe(0)
  })

  it('clamps page to >= 1 so ?page=0 / negatives never produce a negative OFFSET', () => {
    expect(args('page=0').page).toBe(1)
    expect(args('page=-5').page).toBe(1)
    expect(args('page=0').offset).toBe(0)
  })

  it('keeps the offset a safe integer for an absurd ?page=', () => {
    const { offset } = args('page=999999999999999999999&per_page=15')
    expect(Number.isSafeInteger(offset)).toBe(true)
    expect(String(offset)).not.toContain('e')
  })

  it('honors a valid page and computes offset = (page - 1) * perPage', () => {
    const { page, perPage, offset } = args('page=3&per_page=20')
    expect(page).toBe(3)
    expect(perPage).toBe(20)
    expect(offset).toBe(40)
  })

  it('caps per_page at the 100 max', () => {
    expect(INDEX_MAX_PER_PAGE).toBe(100)
    expect(args('per_page=500').perPage).toBe(100)
  })

  it('clamps per_page to >= 1 and falls back to the default on NaN', () => {
    expect(args('per_page=0').perPage).toBe(1)
    expect(args('per_page=abc').perPage).toBe(15)
    expect(args('page=abc').page).toBe(1)
  })
})

describe('buildIndexMeta (index pagination meta)', () => {
  it('full first page with more to come: from/to set, prev null, next -> page=2', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=1'), 1, 15, 15, true)
    expect(meta.has_more_pages).toBe(true)
    expect(meta.page).toBe(1)
    expect(meta.per_page).toBe(15)
    expect(meta.from).toBe(1)
    expect(meta.to).toBe(15)
    expect(meta.prev_page_url).toBeNull()
    expect(meta.next_page_url).toContain('page=2')
    // total-gated fields stay absent without with_count.
    expect(meta.total).toBeUndefined()
    expect(meta.last_page).toBeUndefined()
    expect(meta.first_page_url).toBeUndefined()
    expect(meta.last_page_url).toBeUndefined()
  })

  it('last/partial page: hasMore false -> next null, from/to reflect the offset', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=3'), 3, 15, 7, false)
    expect(meta.has_more_pages).toBe(false)
    expect(meta.from).toBe(31)
    expect(meta.to).toBe(37)
    expect(meta.next_page_url).toBeNull()
    expect(meta.prev_page_url).toContain('page=2')
  })

  it('empty page: from/to null and no next', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=5'), 5, 15, 0, false)
    expect(meta.from).toBeNull()
    expect(meta.to).toBeNull()
    expect(meta.next_page_url).toBeNull()
    expect(meta.prev_page_url).toContain('page=4')
  })

  it('prev/next preserve every OTHER query param, overriding only page', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=2&status=active&sort=-name'), 2, 15, 15, true)
    expect(meta.next_page_url).toContain('status=active')
    expect(meta.next_page_url).toContain('sort=-name')
    expect(meta.next_page_url).toContain('page=3')
    expect(meta.prev_page_url).toContain('status=active')
    expect(meta.prev_page_url).toContain('sort=-name')
    expect(meta.prev_page_url).toContain('page=1')
  })

  it('with_count (total known) adds total, last_page and first/last URLs', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=2'), 2, 15, 15, true, 100)
    expect(meta.total).toBe(100)
    expect(meta.last_page).toBe(7) // Math.max(1, ceil(100 / 15)) = 7
    expect(meta.first_page_url).toContain('page=1')
    expect(meta.last_page_url).toContain('page=7')
  })

  it('last_page floors at 1 for an empty table (matches Paginator interface)', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=1'), 1, 15, 0, false, 0)
    expect(meta.total).toBe(0)
    expect(meta.last_page).toBe(1) // Math.max(1, ceil(0 / 15)) = 1, not 0
    expect(meta.first_page_url).toContain('page=1')
    expect(meta.last_page_url).toContain('page=1')
  })

  it('returns relative pathname+search URLs (no host leak)', () => {
    const meta = buildIndexMeta(new URL('http://x/api/cars?page=1'), 1, 15, 15, true)
    expect(meta.next_page_url).toMatch(/^\/api\/cars\?/)
    expect(meta.next_page_url).not.toContain('http://')
  })

  it('#1960: the index envelope is the flat paginator, with no `meta`', () => {
    /*
     * The route emitted flat Laravel fields at the top level AND a duplicate
     * `meta` object, kept for one transition release after #1960. That release
     * long passed, so `meta` is gone and the top level is the whole answer.
     *
     * `buildIndexMeta` stays: `buildIndexPaginator` delegates to it, and the
     * only difference between the two is `page` vs `current_page`. Comparing
     * them here is what pins that rename as the sole delta.
     */
    const url = new URL('http://x/api/cars?page=2')
    const meta = buildIndexMeta(url, 2, 15, 15, true, 100)
    const envelope = { data: [], ...buildIndexPaginator(url, 2, 15, 15, true, 100) }
    expect(envelope.current_page).toBe(meta.page)
    expect(envelope.per_page).toBe(meta.per_page)
    expect(envelope.from).toBe(meta.from)
    expect(envelope.to).toBe(meta.to)
    expect(envelope.has_more_pages).toBe(meta.has_more_pages)
    expect(envelope.prev_page_url).toBe(meta.prev_page_url)
    expect(envelope.next_page_url).toBe(meta.next_page_url)
    expect(envelope.total).toBe(meta.total)
    expect(envelope.last_page).toBe(meta.last_page)
    expect('meta' in envelope).toBe(false)
  })
})

describe('buildIndexPaginator (flat Laravel index shape)', () => {
  it('exposes current_page at the top level, equal to the old meta.page', () => {
    const url = new URL('http://x/api/cars?page=2')
    const p = buildIndexPaginator(url, 2, 15, 15, true)
    const meta = buildIndexMeta(url, 2, 15, 15, true)
    expect(p.current_page).toBe(2)
    expect(p.current_page).toBe(meta.page)
    // The flat shape renames page -> current_page; there is no `page` key.
    expect((p as any).page).toBeUndefined()
  })

  it('carries the same per_page/from/to/has_more_pages/prev/next as buildIndexMeta', () => {
    const url = new URL('http://x/api/cars?page=3&status=active')
    const p = buildIndexPaginator(url, 3, 15, 7, false)
    const meta = buildIndexMeta(url, 3, 15, 7, false)
    // Deep-equal minus the page->current_page rename.
    const { page: _page, ...metaRest } = meta
    const { current_page: _current, ...pRest } = p
    expect(pRest).toEqual(metaRest)
    expect(p.per_page).toBe(15)
    expect(p.from).toBe(31)
    expect(p.to).toBe(37)
    expect(p.has_more_pages).toBe(false)
    expect(p.next_page_url).toBeNull()
    expect(p.prev_page_url).toContain('page=2')
  })

  it('without with_count: total/last_page/first_page_url/last_page_url stay undefined', () => {
    const p = buildIndexPaginator(new URL('http://x/api/cars?page=1'), 1, 15, 15, true)
    expect(p.total).toBeUndefined()
    expect(p.last_page).toBeUndefined()
    expect(p.first_page_url).toBeUndefined()
    expect(p.last_page_url).toBeUndefined()
  })

  it('with_count adds total, last_page and first/last URLs (last_page floors at 1)', () => {
    const p = buildIndexPaginator(new URL('http://x/api/cars?page=2'), 2, 15, 15, true, 100)
    expect(p.total).toBe(100)
    expect(p.last_page).toBe(7) // Math.max(1, ceil(100 / 15)) = 7
    expect(p.first_page_url).toContain('page=1')
    expect(p.last_page_url).toContain('page=7')

    const empty = buildIndexPaginator(new URL('http://x/api/cars?page=1'), 1, 15, 0, false, 0)
    expect(empty.last_page).toBe(1) // Math.max(1, ceil(0 / 15)) = 1, not 0
  })

  it('empty page: from/to null and no next page', () => {
    const p = buildIndexPaginator(new URL('http://x/api/cars?page=5'), 5, 15, 0, false)
    expect(p.from).toBeNull()
    expect(p.to).toBeNull()
    expect(p.next_page_url).toBeNull()
  })

  it('deep-equals the shared fields of a Model.paginate() envelope', () => {
    // A full page of 15 rows on page 2 of a 100-row table (last_page 7).
    const rows = Array.from({ length: 15 }, (_, i) => ({ id: i + 16 }))
    const expected = toPaginator({ data: rows, meta: { perPage: 15, page: 2, total: 100, lastPage: 7 } })
    const p = buildIndexPaginator(new URL('http://x/api/cars?page=2'), 2, 15, rows.length, true, 100)
    // Prove a client can treat a generated-endpoint list response and a
    // Model.paginate() response identically across the shared paginator fields
    // (the flat shape omits `path`, so compare shared keys, not strict equality).
    expect(p.current_page).toBe(expected.current_page)
    expect(p.per_page).toBe(expected.per_page)
    expect(p.total).toBe(expected.total)
    expect(p.last_page).toBe(expected.last_page)
    expect(p.from).toBe(expected.from)
    expect(p.to).toBe(expected.to)
    expect(p.has_more_pages).toBe(expected.has_more_pages)
  })
})

// stacksjs/stacks#2364 — the shape rule from #2224 was correct in this package
// and absent from the vendored `storage/framework/orm/routes.ts` an app actually
// ran, so a generated PATCH registered alongside a hand-written one and answered
// without its authorization check. The rule lives here, pure, so it can be
// asserted directly rather than inferred from the generator's source.
describe('findShadowingRoute (which generated routes must not register) (#2364)', () => {
  const userRoutes = [
    { method: 'GET', path: '/api/sites' },
    { method: 'PATCH', path: '/api/sites/{siteId}' },
    { method: 'DELETE', path: '/api/sites/:siteId' },
    { method: 'GET', path: '/api/sites/{siteId}/stats' },
  ]

  it('finds a hand-written route whose parameter is named differently', () => {
    expect(findShadowingRoute(userRoutes, 'PATCH', '/api/sites/{id}')?.path)
      .toBe('/api/sites/{siteId}')
  })

  // The reported blast radius was wider than PATCH: DELETE collided too, and a
  // probe asserting only "not 200" could not tell a 403 guard from the generated
  // handler's 400.
  it('covers every item-level verb, not just the one that was noticed', () => {
    expect(findShadowingRoute(userRoutes, 'DELETE', '/api/sites/{id}')).toBeDefined()
  })

  it('matches the colon spelling the router also accepts', () => {
    expect(findShadowingRoute([{ method: 'PUT', path: '/api/sites/:siteId' }], 'PUT', '/api/sites/{id}'))
      .toBeDefined()
  })

  it('matches a collection route, which literal comparison also got right', () => {
    expect(findShadowingRoute(userRoutes, 'GET', '/api/sites')?.path).toBe('/api/sites')
  })

  it('does not treat a different verb on the same path as a collision', () => {
    expect(findShadowingRoute(userRoutes, 'POST', '/api/sites/{id}')).toBeUndefined()
  })

  it('does not treat a longer path as a collision', () => {
    // `/api/sites/{siteId}/stats` has one more segment, so the item route is free.
    expect(findShadowingRoute(
      [{ method: 'GET', path: '/api/sites/{siteId}/stats' }],
      'GET',
      '/api/sites/{id}',
    )).toBeUndefined()
  })

  it('does not treat a different resource as a collision', () => {
    expect(findShadowingRoute(userRoutes, 'PATCH', '/api/users/{id}')).toBeUndefined()
  })

  it('returns nothing when the app registered no routes at all', () => {
    expect(findShadowingRoute([], 'PATCH', '/api/sites/{id}')).toBeUndefined()
  })

  it('tolerates a route whose path is missing rather than throwing', () => {
    expect(findShadowingRoute([{ method: 'PATCH' }], 'PATCH', '/api/sites/{id}')).toBeUndefined()
  })
})

describe('indexRouteShapes', () => {
  it('indexes parameter-independent shapes per method and keeps the first route', () => {
    const first = { method: 'PATCH', path: '/api/sites/{siteId}', source: 'user' }
    const duplicate = { method: 'PATCH', path: '/api/sites/:id', source: 'generated' }
    const get = { method: 'GET', path: '/api/sites/{id}', source: 'read' }
    const index = indexRouteShapes([first, duplicate, get])

    expect(index.size).toBe(2)
    expect(index.get(routeShapeKey('PATCH', '/api/sites/{id}'))).toBe(first)
    expect(index.get(routeShapeKey('GET', '/api/sites/{siteId}'))).toBe(get)
  })
})

/**
 * Row scoping for generated mutating routes (stacksjs/stacks#2375).
 *
 * `resolveOwnership` returns `{ enforced: false }` for a model that declares
 * neither `ownership` nor an owner column, so its generated store/update/
 * destroy routes have no row-level check: authentication says who is calling
 * and nothing says which rows are theirs. That is deliberate for a public
 * catalog table and a footgun everywhere else, because declaring nothing is
 * what a model does by accident as well as on purpose.
 *
 * The call made here: fail closed. The default is `'deny'`, so a model that
 * has said nothing gets no mutating routes, and a model restores them by
 * saying who owns a row or by declaring `ownership: false` to say nothing
 * does. `'warn'` remains as the pre-0.75 posture for apps that need it.
 */
describe('resolveRowScopingPolicy', () => {
  it('defaults to deny when nothing is configured', () => {
    expect(resolveRowScopingPolicy(undefined)).toBe('deny')
    expect(resolveRowScopingPolicy(null)).toBe('deny')
  })

  it('honours an explicitly configured warn', () => {
    expect(resolveRowScopingPolicy('warn')).toBe('warn')
    expect(resolveRowScopingPolicy('WARN')).toBe('warn')
  })

  it('honours a configured deny', () => {
    expect(resolveRowScopingPolicy('deny')).toBe('deny')
    expect(resolveRowScopingPolicy('DENY')).toBe('deny')
  })

  it('lets the env override config, so CI can try the strict posture', () => {
    expect(resolveRowScopingPolicy('warn', 'deny')).toBe('deny')
    expect(resolveRowScopingPolicy('deny', 'warn')).toBe('warn')
  })

  it('falls back to the safe default on an unrecognised value rather than throwing', () => {
    // A typo in a security setting should not take the API down, and it should
    // not quietly buy the permissive posture either: anything unrecognised
    // lands on 'deny'. Only the exact string 'warn' opts out.
    expect(resolveRowScopingPolicy('strict')).toBe('deny')
    expect(resolveRowScopingPolicy(42)).toBe('deny')
  })
})

describe('describeUnscopedMutatingModels', () => {
  it('says nothing when every model is scoped', () => {
    expect(describeUnscopedMutatingModels([], 'warn')).toBeNull()
  })

  it('names the models, the count and both ways to scope one', () => {
    const report = describeUnscopedMutatingModels(['User', 'Team'], 'warn')

    expect(report).toContain('2 model(s)')
    expect(report).toContain('Team, User')
    expect(report).toContain('ownership')
    expect(report).toContain('team_id')
    expect(report).toContain('rowScoping')
  })

  it('says what was withheld under deny, and how to get it back', () => {
    const report = describeUnscopedMutatingModels(['Post'], 'deny')

    expect(report).toContain('NOT registering')
    expect(report).toContain('Post')
    expect(report).toContain('restore its writes')
  })

  it('is one message, not one per model', () => {
    const report = describeUnscopedMutatingModels(['A', 'B', 'C', 'D'], 'warn')

    // The sibling warning about public reads was demoted to `debug` because a
    // line per model on every boot is how a warning stops being read.
    expect(report?.split('\n')).toHaveLength(1)
  })
})

/**
 * `dashboard.roles` gating the generated API, not only the sidebar row
 * (stacksjs/stacks#2883).
 *
 * #1843 gave models a `dashboard.roles` list and taught the sidebar to hide
 * rows a viewer's roles do not match. Nothing carried the same list to the
 * routes behind those rows, so a model declaring `roles: ['admin']` registered
 * `['auth']` and served every row of itself - and accepted a DELETE and a
 * bulk-delete - to anyone signed in. Reproduced by booting the real generator
 * against a throwaway project in model-dashboard-roles.test.ts.
 */
describe('dashboardRoleMiddleware', () => {
  it('turns a role list into one any-of middleware entry', () => {
    expect(dashboardRoleMiddleware({ roles: ['admin'] })).toBe('role:admin')
    expect(dashboardRoleMiddleware({ roles: ['admin', 'dev'] })).toBe('role:admin,dev')
  })

  it('trims and drops blank or non-string entries', () => {
    expect(dashboardRoleMiddleware({ roles: [' admin ', '', 'dev', 42 as any, null as any] })).toBe('role:admin,dev')
  })

  it('is null without roles to gate on', () => {
    for (const dashboard of [undefined, null, {}, { roles: [] }, { roles: ['', '  '] }, { roles: 'admin' }])
      expect(dashboardRoleMiddleware(dashboard)).toBeNull()
  })

  it('is null when the model opts out of enforcement', () => {
    // The row stays hidden; the endpoints stay as the `useApi` middleware
    // leaves them. An explicit opt-out, because the silent version of it was
    // the bug being fixed.
    expect(dashboardRoleMiddleware({ roles: ['admin'], enforce: false })).toBeNull()
    expect(dashboardRoleMiddleware({ roles: ['admin'], enforce: true })).toBe('role:admin')
  })

  it('treats a non-boolean enforce as unset rather than as an opt-out', () => {
    // A typo must not silently reopen the API the roles list closed.
    for (const enforce of [0 as any, '' as any, 'false' as any, null as any])
      expect(dashboardRoleMiddleware({ roles: ['admin'], enforce })).toBe('role:admin')
  })
})

describe('resolveApiMiddleware with dashboard.roles', () => {
  it('appends the role to both sides of the secure default', () => {
    expect(resolveApiMiddleware(true, { roles: ['admin'] }))
      .toEqual({ read: ['auth', 'role:admin'], write: ['auth', 'role:admin'], declared: false })
  })

  it('appends to a declared list without disturbing its order', () => {
    expect(resolveApiMiddleware({ middleware: ['auth', 'throttle'] }, { roles: ['admin', 'dev'] }))
      .toEqual({ read: ['auth', 'throttle', 'role:admin,dev'], write: ['auth', 'throttle', 'role:admin,dev'], declared: true })
  })

  it('leaves an explicitly empty side empty', () => {
    // `middleware: { read: [] }` is a public catalog asked for in as many
    // words. Closing it from a sidebar field would undo a decision the app
    // stated; the contradiction is warned about at boot instead.
    expect(resolveApiMiddleware({ middleware: { read: [], write: ['auth'] } }, { roles: ['admin'] }))
      .toEqual({ read: [], write: ['auth', 'role:admin'], declared: true })
    expect(resolveApiMiddleware({ middleware: [] }, { roles: ['admin'] }))
      .toEqual({ read: [], write: [], declared: true })
  })

  it('lets an explicit role entry win over the derived one, per side', () => {
    expect(resolveApiMiddleware({ middleware: { read: ['auth', 'role:dev'], write: ['auth'] } }, { roles: ['admin'] }))
      .toEqual({ read: ['auth', 'role:dev'], write: ['auth', 'role:admin'], declared: true })
  })

  it('does not double-append when the declared list already names the same role', () => {
    expect(resolveApiMiddleware({ middleware: ['auth', 'role:admin'] }, { roles: ['admin'] }))
      .toEqual({ read: ['auth', 'role:admin'], write: ['auth', 'role:admin'], declared: true })
  })

  it('changes nothing for a model with no dashboard roles', () => {
    // The framework's own 107 models declare none, so an upgrade moves nothing.
    expect(resolveApiMiddleware(true, undefined)).toEqual({ read: ['auth'], write: ['auth'], declared: false })
    expect(resolveApiMiddleware(true, { label: 'Audit Trail' })).toEqual({ read: ['auth'], write: ['auth'], declared: false })
    expect(resolveApiMiddleware(true)).toEqual({ read: ['auth'], write: ['auth'], declared: false })
  })
})

describe('describeContradictoryRoleGates', () => {
  it('names a model whose roles gate an ability its middleware opened', () => {
    expect(describeContradictoryRoleGates([{ model: 'AuditTrail', abilities: ['index'] }]))
      .toContain('AuditTrail (index)')
  })

  it('lists every ability and every model, and says what to do about it', () => {
    const message = describeContradictoryRoleGates([
      { model: 'AuditTrail', abilities: ['index', 'show'] },
      { model: 'Ledger', abilities: ['destroy'] },
    ])
    expect(message).toContain('AuditTrail (index, show)')
    expect(message).toContain('Ledger (destroy)')
    expect(message).toContain('dashboard.enforce')
  })

  it('is null when nothing contradicts, so the caller logs nothing', () => {
    expect(describeContradictoryRoleGates([])).toBeNull()
  })
})

/**
 * Per-ability middleware (stacksjs/stacks#2883).
 *
 * The read/write split expresses "may look, may not change". It cannot express
 * "may create, may not delete", because store and destroy share the write
 * bucket - and that distinction is most of what a tiered app means by giving a
 * role fewer actions. The five ability names are the ones the trait's `routes`
 * list already uses, so this adds a granularity rather than a vocabulary.
 */
describe('resolveAbilityMiddleware', () => {
  const abilitiesOf = (useApi: unknown, dashboard?: unknown) => resolveAbilityMiddleware(useApi, dashboard).abilities

  it('covers exactly the five generated abilities', () => {
    expect(API_ABILITIES).toEqual(['index', 'show', 'store', 'update', 'destroy'])
    expect(Object.keys(abilitiesOf(true)).sort()).toEqual([...API_ABILITIES].sort())
  })

  it('spreads each side over its abilities when nothing finer is declared', () => {
    expect(abilitiesOf({ middleware: { read: ['auth'], write: ['auth', 'team'] } })).toEqual({
      index: ['auth'],
      show: ['auth'],
      store: ['auth', 'team'],
      update: ['auth', 'team'],
      destroy: ['auth', 'team'],
    })
  })

  it('lets one ability override the side it belongs to', () => {
    // The shape a tiered app actually wants: everyone signed in may read and
    // write, and only an admin may delete.
    expect(abilitiesOf({ middleware: { read: ['auth'], write: ['auth'], destroy: ['auth', 'role:admin'] } })).toEqual({
      index: ['auth'],
      show: ['auth'],
      store: ['auth'],
      update: ['auth'],
      destroy: ['auth', 'role:admin'],
    })
  })

  it('takes ability keys with no side declared, the rest falling back to auth', () => {
    expect(abilitiesOf({ middleware: { destroy: ['auth', 'role:admin'] } })).toEqual({
      index: ['auth'],
      show: ['auth'],
      store: ['auth'],
      update: ['auth'],
      destroy: ['auth', 'role:admin'],
    })
  })

  it('opens a single ability without opening its side', () => {
    expect(abilitiesOf({ middleware: { index: [] } })).toEqual({
      index: [],
      show: ['auth'],
      store: ['auth'],
      update: ['auth'],
      destroy: ['auth'],
    })
  })

  it('accepts the string shorthand per ability', () => {
    expect(abilitiesOf({ middleware: { destroy: 'role:admin' } }).destroy).toEqual(['role:admin'])
  })

  it('spreads a flat list and a bare `true` over all five', () => {
    expect(abilitiesOf(true)).toEqual({ index: ['auth'], show: ['auth'], store: ['auth'], update: ['auth'], destroy: ['auth'] })
    expect(abilitiesOf({ middleware: ['throttle'] })).toEqual({
      index: ['throttle'],
      show: ['throttle'],
      store: ['throttle'],
      update: ['throttle'],
      destroy: ['throttle'],
    })
  })

  it('appends a dashboard role to an ability-specific list too', () => {
    expect(abilitiesOf({ middleware: { destroy: ['auth'] } }, { roles: ['admin'] })).toEqual({
      index: ['auth', 'role:admin'],
      show: ['auth', 'role:admin'],
      store: ['auth', 'role:admin'],
      update: ['auth', 'role:admin'],
      destroy: ['auth', 'role:admin'],
    })
  })

  it('leaves an explicitly emptied ability empty, and lets its own role win', () => {
    expect(abilitiesOf({ middleware: { index: [], destroy: ['auth', 'role:dev'] } }, { roles: ['admin'] })).toEqual({
      index: [],
      show: ['auth', 'role:admin'],
      store: ['auth', 'role:admin'],
      update: ['auth', 'role:admin'],
      destroy: ['auth', 'role:dev'],
    })
  })

  it('still reports the coarse sides, which the boot warnings read', () => {
    const resolved = resolveAbilityMiddleware({ middleware: { read: [], write: ['auth'] } })
    expect(resolved.read).toEqual([])
    expect(resolved.write).toEqual(['auth'])
    expect(resolved.declared).toBe(true)
  })
})

/**
 * Consulting a model's policy from a generated route (stacksjs/stacks#2883).
 *
 * `policy.ts` declared Nova's vocabulary and 0 of the 750 default actions
 * consulted it, because nothing could: resolution keyed on
 * `args[0].constructor.name` and these handlers hold rows the query builder
 * returned, whose constructor is `Object`. `Gate.inspectFor` resolves by model
 * name; this flattens its three-state answer into what a handler needs.
 *
 * Dependency-injected so the three decisions are testable without an auth
 * module, a database or an HTTP request - which is the whole reason the logic
 * does not live inside the handlers.
 */
describe('policyDecision', () => {
  const gateWith = (verdict: { isAllowed: boolean, message?: string } | null, policed = true) => ({
    gate: async () => ({
      hasPolicy: () => policed,
      inspectFor: async () => verdict,
    }),
    user: async () => ({ id: 7 }),
  })

  it('asks the ability each route means, in Nova\'s vocabulary not the trait\'s', () => {
    // `index` reads a collection, which is `viewAny`; `show` reads one row,
    // which is `view`. A policy speaks the former.
    expect(POLICY_ABILITY).toEqual({
      index: 'viewAny',
      show: 'view',
      store: 'create',
      update: 'update',
      destroy: 'delete',
    })
  })

  it('changes nothing when the model has no policy', async () => {
    // The state all 107 framework models and every existing app are in. This
    // is what keeps wiring policies in from being a breaking change.
    expect(await policyDecision('Order', 'delete', gateWith({ isAllowed: false }, false), { id: 1 })).toBeNull()
  })

  it('changes nothing when the policy allows', async () => {
    expect(await policyDecision('Order', 'view', gateWith({ isAllowed: true }), { id: 1 })).toBeNull()
  })

  it('refuses with the policy\'s own message', async () => {
    expect(await policyDecision('Order', 'delete', gateWith({ isAllowed: false, message: 'Only the owner may void an order.' }), { id: 1 }))
      .toEqual({ status: 403, message: 'Only the owner may void an order.' })
  })

  it('refuses with a default message when the policy gave none', async () => {
    expect(await policyDecision('Order', 'delete', gateWith({ isAllowed: false }), { id: 1 }))
      .toEqual({ status: 403, message: 'This action is unauthorized.' })
  })

  it('treats a null verdict as no opinion, not as a refusal', async () => {
    // `inspectFor` answers null for an unregistered policy, and `hasPolicy`
    // has already said there is one - but if the two ever disagree, the
    // absence of an opinion must not read as a denial.
    expect(await policyDecision('Order', 'delete', gateWith(null), { id: 1 })).toBeNull()
  })

  it('proceeds when the auth module cannot be loaded at all', async () => {
    // The policy registry lives in that module, so if it is unreachable then
    // no policy can have been registered either and there is nothing to
    // enforce. 403-ing here would brick every generated route in an app that
    // has no policies, which is most of them.
    const missing = {
      gate: async () => {
        throw new Error('Cannot find module @stacksjs/auth')
      },
      user: async () => null,
    }

    expect(await policyDecision('Order', 'delete', missing, { id: 1 })).toBeNull()
    expect(await policyDecision('Order', 'delete', { gate: async () => null, user: async () => null }, { id: 1 })).toBeNull()
  })

  it('refuses when a policy throws, because that model HAS one', async () => {
    // The opposite case to a missing module: there is something to enforce and
    // we could not get the answer. Fails closed.
    const throwing = {
      gate: async () => ({
        hasPolicy: () => true,
        inspectFor: async () => {
          throw new Error('no such table: orders')
        },
      }),
      user: async () => ({ id: 7 }),
    }

    expect(await policyDecision('Order', 'delete', throwing, { id: 1 })).toEqual({ status: 403, message: 'This action is unauthorized.' })
  })

  it('does not resolve the caller for an unpoliced model', async () => {
    // Resolving the user costs a token lookup and a query. An unpoliced model
    // pays one Map lookup for all of this.
    let resolved = 0
    const deps = {
      gate: async () => ({ hasPolicy: () => false, inspectFor: async () => null }),
      user: async () => {
        resolved++
        return { id: 7 }
      },
    }

    await policyDecision('Order', 'viewAny', deps)
    expect(resolved).toBe(0)
  })

  it('passes the subject through, and omits it entirely when there is none', async () => {
    // `create?(user)` takes no model in the Policy interface, so `store` must
    // not invent one.
    const seen: unknown[][] = []
    const deps = {
      gate: async () => ({
        hasPolicy: () => true,
        inspectFor: async (_m: string, _a: string, _u: unknown, ...args: unknown[]) => {
          seen.push(args)
          return { isAllowed: true }
        },
      }),
      user: async () => ({ id: 7 }),
    }

    await policyDecision('Order', 'view', deps, { id: 1, ownerId: 7 })
    await policyDecision('Order', 'create', deps)

    expect(seen).toEqual([[{ id: 1, ownerId: 7 }], []])
  })
})

describe('unrestricted auth-only write warnings', () => {
  it('detects role and permission middleware entries', async () => {
    const { hasRoleOrAuthorizationMiddleware } = await import('../src/auto-crud')
    expect(hasRoleOrAuthorizationMiddleware(['auth'])).toBe(false)
    expect(hasRoleOrAuthorizationMiddleware(['auth', 'throttle:60,1'])).toBe(false)
    expect(hasRoleOrAuthorizationMiddleware(['auth', 'role:admin'])).toBe(true)
    expect(hasRoleOrAuthorizationMiddleware(['auth', 'permission:products.write'])).toBe(true)
    expect(hasRoleOrAuthorizationMiddleware(['auth', 'can:manage-catalog'])).toBe(true)
  })

  it('formats one startup warning naming affected models and abilities', async () => {
    const { describeUnrestrictedAuthWrites } = await import('../src/auto-crud')
    expect(describeUnrestrictedAuthWrites([])).toBeNull()

    const report = describeUnrestrictedAuthWrites([
      { model: 'Store', abilities: ['store', 'update', 'destroy'] },
      { model: 'Coupon', abilities: ['store'] },
    ])
    expect(report).toContain('WARNING: 2 model(s)')
    expect(report).toContain('Coupon (store)')
    expect(report).toContain('Store (store, update, destroy)')
    expect(report).toContain('role:*')
  })
})

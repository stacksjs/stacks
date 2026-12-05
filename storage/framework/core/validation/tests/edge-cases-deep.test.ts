import { HttpError } from '@stacksjs/error-handling/http-error'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  applyConditionals,
  checkHibpUncompromised,
  clearErrors,
  evaluateFieldConditions,
  excludeIf,
  excludeUnless,
  expandWildcardTargets,
  FormRequest,
  getErrors,
  isArray,
  isBoolean,
  isFunction,
  isNull,
  isNullOrUndefined,
  isNumber,
  isObject,
  isString,
  isUndefined,
  isValuePresent,
  objectWithContext,
  Password,
  prohibited,
  prohibitedIf,
  prohibitedUnless,
  requiredIf,
  requiredUnless,
  requiredWith,
  requiredWithAll,
  requiredWithout,
  requiredWithoutAll,
  Rule,
  schema,
  shouldApplyConditional,
  ValidatedInput,
  validateObjectWithContext,
} from '../src'
import { gatherRequestInput, validate, validateWithBag } from '../src/request-validator'

afterEach(() => {
  Password.resetDefaults()
  Password.useUncompromisedVerifier(null)
  Password.useRangeFetcher(null)
  Rule.useDatabaseRunner(null)
  clearErrors()
  clearErrors('checkout')
})

describe('@stacksjs/validation deep edge cases', () => {
  describe('conditional rules, prototype isolation & validator immutability', () => {
    test('isValuePresent distinguishes falsy-but-present values from absent/empty ones', () => {
      for (const present of [0, -0, false, Number.NaN, ' ', '0', {}, [0], [undefined]]) {
        expect(isValuePresent(present)).toBe(true)
      }
      for (const absent of [undefined, null, '', []]) {
        expect(isValuePresent(absent)).toBe(false)
      }
    })

    test('never leaks Object.prototype properties through top-level or nested dot-path sibling lookups', () => {
      const parent = { meta: {} }
      const condProto = requiredIf('meta.toString', (v: unknown) => v !== undefined)
      expect(evaluateFieldConditions(condProto, parent).forceRequired).toBe(false)

      const condTopProto = requiredIf('toString', (v: unknown) => v !== undefined)
      expect(evaluateFieldConditions(condTopProto, parent).forceRequired).toBe(false)

      const condDunder = prohibitedIf('meta.__proto__', Object.prototype)
      expect(evaluateFieldConditions(condDunder, parent).prohibited).toBe(false)

      const condWithProto = requiredWith('meta.toString', 'meta.constructor', 'constructor', '__proto__')
      expect(evaluateFieldConditions(condWithProto, parent).forceRequired).toBe(false)

      expect(shouldApplyConditional({ field: 'toString', match: (v: unknown) => v !== undefined, refine: v => v }, parent)).toBe(false)
      expect(shouldApplyConditional({ field: 'x', match: 1, refine: v => v }, null)).toBe(false)
      expect(shouldApplyConditional({ field: 'x', match: 1, refine: v => v }, undefined)).toBe(false)
    })

    test('requiredWithAll() and requiredWithoutAll() with zero fields never force-require vacuously', () => {
      expect(evaluateFieldConditions(requiredWithAll(), { a: 1 }).forceRequired).toBe(false)
      expect(evaluateFieldConditions(requiredWithoutAll(), {}).forceRequired).toBe(false)
      expect(evaluateFieldConditions(requiredWith(), { a: 1 }).forceRequired).toBe(false)
      expect(evaluateFieldConditions(requiredWithout(), {}).forceRequired).toBe(false)
    })

    test('precedence: excludeIf/excludeUnless drop field before prohibited/required, and prohibited allows empty values', () => {
      const validator = objectWithContext({
        mode: schema.string().required(),
        secret: schema.string().optional().prohibitedIf('mode', 'public').excludeIf('mode', 'ignored'),
        code: schema.string().optional().requiredUnless('mode', 'guest').excludeUnless('mode', 'strict'),
        legacy: prohibited(),
        note: schema.string().optional().prohibitedUnless('mode', 'admin'),
      })

      // mode='ignored': secret excluded (not prohibited, omitted from cleaned output), code excluded, note prohibited
      const r1 = validator.validate({ mode: 'ignored', secret: 'leak', code: 'x', legacy: '', note: '' } as any)
      expect(r1.valid).toBe(true)
      expect('secret' in (r1 as any).value).toBe(false)
      expect('code' in (r1 as any).value).toBe(false)

      // mode='public': secret is prohibited; present value fails, empty array/string/null passes
      expect(validator.validate({ mode: 'public', secret: 'boom' } as any).valid).toBe(false)
      expect(validator.validate({ mode: 'public', secret: '' } as any).valid).toBe(true)

      // mode='admin': note allowed, legacy still prohibited if present
      expect(validator.validate({ mode: 'admin', note: 'ok', legacy: 'bad' } as any).valid).toBe(false)
      expect(validator.validate({ mode: 'admin', note: 'ok', legacy: null } as any).valid).toBe(true)

      // Standalone helpers: excludeIf / excludeUnless / prohibitedUnless / requiredUnless
      expect(evaluateFieldConditions(excludeIf('a', 1), { a: 1 }).excluded).toBe(true)
      expect(evaluateFieldConditions(excludeUnless('a', 1), { a: 2 }).excluded).toBe(true)
      expect(evaluateFieldConditions(prohibitedUnless('a', 1), { a: 2 }).prohibited).toBe(true)
      expect(evaluateFieldConditions(requiredUnless('a', 1), { a: 2 }).forceRequired).toBe(true)
    })

    test('applyConditionals clones base validator so .when() never mutates shared schema across calls', () => {
      const baseField = schema.string().optional().when('vip', true, v => v.required().min(5))
      const obj = objectWithContext({
        vip: schema.boolean().required(),
        code: baseField,
      })

      // First call triggers .when()
      expect(obj.validate({ vip: true, code: 'abc' } as any).valid).toBe(false)
      expect(obj.validate({ vip: true, code: 'abcde' } as any).valid).toBe(true)

      // Base field must remain untouched (optional, no min(5)) when vip is false
      expect(baseField.isRequired).toBe(false)
      expect(obj.validate({ vip: false } as any).valid).toBe(true)
      expect(obj.validate({ vip: false, code: 'a' } as any).valid).toBe(true)

      // Direct applyConditionals returns exact reference when no clause matches
      expect(applyConditionals(baseField, { vip: false })).toBe(baseField)
    })
  })

  describe('objectWithContext, wildcards & prototype safety', () => {
    test('expandWildcardTargets handles empty arrays, 2D wildcards, primitives, and missing intermediate paths', () => {
      expect(expandWildcardTargets('items.*.email', { items: [] })).toEqual([])
      expect(expandWildcardTargets('items.*.email', { items: 'not-an-array' })).toEqual([])
      expect(expandWildcardTargets('items.*.email', {})).toEqual([])

      const nested = expandWildcardTargets('matrix.*.*', { matrix: [[1, 2], [3]] })
      expect(nested.map(t => [t.concretePath, t.value])).toEqual([
        ['matrix.0.0', 1],
        ['matrix.0.1', 2],
        ['matrix.1.0', 3],
      ])

      // Mixed null/primitive/object items in array
      const mixed = expandWildcardTargets('items.*.email', {
        items: [null, 42, { email: 'a@b.com' }, {}],
      })
      expect(mixed.map(t => [t.concretePath, t.present, t.value])).toEqual([
        ['items.0.email', false, undefined],
        ['items.1.email', false, undefined],
        ['items.2.email', true, 'a@b.com'],
        ['items.3.email', false, undefined],
      ])
    })

    test('wildcard async rules respect excludeIf on any rule in the rule list regardless of order', async () => {
      const queried: string[] = []
      const runner = async (spec: { value: unknown }) => {
        queried.push(String(spec.value))
        return true // would fail Rule.unique if called!
      }

      const result = await validateObjectWithContext(
        {
          'items.*.email': [
            Rule.unique('users', 'email').using(runner),
            schema.string().email().excludeIf('skip', true),
          ],
        },
        {
          items: [
            { email: 'skip-me@example.com', skip: true },
            { email: 'check-me@example.com', skip: false },
          ],
        },
      )

      expect(result.valid).toBe(false)
      // Must ONLY have queried the non-excluded item!
      expect(queried).toEqual(['check-me@example.com'])
      expect(Object.keys(result.errors as Record<string, unknown>)).toEqual(['items.1.email'])
    })

    test('strict mode allows wildcard root keys, rejects unknown keys, and protects Object.prototype from __proto__ payloads', () => {
      const strictObj = objectWithContext({
        'tags.*': schema.string().min(1),
      }).strict()

      expect(strictObj.validate({ tags: ['a', 'b'] } as any).valid).toBe(true)
      const withExtra = strictObj.validate({ tags: ['a'], extra: 1 } as any)
      expect(withExtra.valid).toBe(false)
      expect((withExtra.errors as Record<string, unknown>).extra).toBeDefined()

      // Adversarial JSON payload with own "__proto__" key
      const evilPayload = JSON.parse('{"tags":["ok"],"__proto__":{"polluted":true}}')
      const evilRes = strictObj.validate(evilPayload)
      expect(evilRes.valid).toBe(false)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()

      // Non-strict with explicit __proto__ key does not pollute Object.prototype
      const nonStrict = objectWithContext({ name: schema.string().required() })
      const ok = nonStrict.validate(JSON.parse('{"name":"safe","__proto__":{"polluted":true}}'))
      expect(ok.valid).toBe(true)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })

    test('handles null/undefined/array/primitive inputs and custom object rules cleanly', () => {
      const req = objectWithContext({ a: schema.string().required() }).setFieldName('payload')
      expect(req.validate(null as any).valid).toBe(false)
      expect(req.validate(undefined as any).valid).toBe(false)
      expect(req.validate([] as any).valid).toBe(false)
      expect(req.validate('str' as any).valid).toBe(false)

      const opt = objectWithContext({ a: schema.string().required() }).optional()
      expect(opt.validate(null as any)).toEqual({ valid: true, errors: [] })
      expect(opt.setIsPartOfShape(true).validate(undefined as any)).toEqual({ valid: true, errors: {} })

      const withCustom = objectWithContext({
        min: schema.number().required(),
        max: schema.number().required(),
      })
        .setFieldName('range')
        .custom(v => v.min <= v.max, 'min must be <= max')
        .custom(v => v.max - v.min <= 100, 'span must be <= 100')

      const badRange = withCustom.validate({ min: 200, max: 10 })
      expect(badRange.valid).toBe(false)
      expect((badRange.errors as Record<string, Array<{ message: string }>>).range).toHaveLength(1)
      expect((badRange.errors as Record<string, Array<{ message: string }>>).range![0]!.message).toBe('min must be <= max')
    })
  })

  describe('Password builder & HIBP k-anonymity edge cases', () => {
    test('rejects invalid min, max, and uncompromised threshold bounds with RangeError', () => {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => Password.min(bad)).toThrow(RangeError)
        expect(() => Password.max(bad)).toThrow(RangeError)
        expect(() => Password.uncompromised(bad)).toThrow(RangeError)
      }
      expect(Password.min(0).max(0).optional().validate('').valid).toBe(true)
    })

    test('supports Unicode letters, mixed case, Unicode digits, symbols, and custom messages', () => {
      const rule = Password.min(4).max(20).letters().mixedCase().numbers().symbols().messages({
        min: 'too short',
        max: 'too long',
        letters: 'need letter',
        mixedCase: 'need mixed',
        numbers: 'need digit',
        symbols: 'need symbol',
      })

      // Greek mixed case + Arabic-Indic digit + star symbol
      expect(rule.validate('Δδ٢★').valid).toBe(true)

      // Whitespace does NOT count as a symbol
      const spaceOnly = rule.validate('Aa1    ')
      expect(spaceOnly.valid).toBe(false)
      expect((spaceOnly.errors as Array<{ message: string }>).map(e => e.message)).toEqual(['need symbol'])

      // Non-string fails cleanly
      const nonStr = rule.validate(123456)
      expect(nonStr.valid).toBe(false)

      // Optional allows empty, required rejects empty
      expect(Password.min(8).optional().validate('').valid).toBe(true)
      expect(Password.min(8).optional().validate(null).valid).toBe(true)
      expect(Password.min(8).required().validate('').valid).toBe(false)
    })

    test('checkHibpUncompromised transmits only 5-char SHA-1 prefix and enforces exact threshold boundary', async () => {
      // SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
      const seenPrefixes: string[] = []
      const fakeFetcher = async (prefix: string) => {
        seenPrefixes.push(prefix)
        return [
          'malformed-line-without-colon',
          '',
          '00000000000000000000000000000000000:notanumber',
          '1e4c9b93f3f0682250b6cf8331b7ee68fd8:5\r',
        ].join('\r\n')
      }

      // count = 5: threshold 5 is safe (count <= threshold), threshold 4 is compromised (count > threshold)
      expect(await checkHibpUncompromised('password', 5, fakeFetcher)).toBe(true)
      expect(await checkHibpUncompromised('password', 4, fakeFetcher)).toBe(false)
      expect(seenPrefixes).toEqual(['5BAA6', '5BAA6'])

      // Uncompromised Password rule via useRangeFetcher and custom message
      Password.useRangeFetcher(fakeFetcher)
      const pw = Password.min(6).uncompromised(0).messages({ uncompromised: 'leaked!' })
      const res = await pw.validateAsync('password')
      expect(res.valid).toBe(false)
      expect((res.errors as Array<{ message: string }>)[0]!.message).toBe('leaked!')

      // Empty string skips async HIBP lookup
      const emptyRes = await pw.validateAsync('')
      expect(emptyRes.valid).toBe(true)
    })
  })

  describe('FormRequest lifecycle, stale-state clearing, ValidatedInput & gatherRequestInput', () => {
    test('executes full lifecycle in exact order and short-circuits on authorize() or validation failure', async () => {
      const trace: string[] = []

      class OrderRequest extends FormRequest<{ email: string, qty: number }> {
        override errorBag = 'checkout'
        private allowAuth: boolean
        private failAfter: boolean

        constructor(req: Record<string, unknown>, opts: { allowAuth?: boolean, failAfter?: boolean } = {}) {
          super(req)
          this.allowAuth = opts.allowAuth ?? true
          this.failAfter = opts.failAfter ?? false
        }

        override authorize() {
          trace.push('authorize')
          return this.allowAuth
        }

        override prepareForValidation() {
          trace.push('prepare')
          if (typeof this.get('email') === 'string') {
            this.merge({ email: String(this.get('email')).trim().toLowerCase() })
          }
        }

        override rules() {
          trace.push('rules')
          return {
            email: schema.string().required().email(),
            qty: schema.number().required().min(1),
          }
        }

        override messages() {
          return {
            'email.email': 'The :attribute is not valid.',
          }
        }

        override attributes() {
          return { email: 'contact email' }
        }

        override after() {
          return [
            (ctx) => {
              trace.push('after')
              if (this.failAfter) {
                ctx.addError('qty', 'Insufficient inventory')
              }
            },
          ]
        }

        override passedValidation() {
          trace.push('passed')
        }
      }

      // 1. Unauthorized short-circuits with 403 before prepare/rules/after/passed
      trace.length = 0
      const unauth = new OrderRequest({ email: 'a@b.com', qty: 1 }, { allowAuth: false })
      await expect(unauth.validate()).rejects.toMatchObject({ status: 403 })
      expect(trace).toEqual(['authorize'])
      expect(() => unauth.validated()).toThrow()
      expect(() => unauth.safe()).toThrow()

      // 2. Rule failure uses attribute substitution and errorBag, skips after/passed
      trace.length = 0
      const badRules = new OrderRequest({ email: '  not-an-email  ', qty: 2 })
      try {
        await badRules.validate()
        throw new Error('Expected 422')
      }
      catch (err) {
        expect(err).toBeInstanceOf(HttpError)
        expect((err as HttpError).status).toBe(422)
        expect(getErrors('checkout')[0]!.message).toContain('contact email')
      }
      expect(trace).toEqual(['authorize', 'prepare', 'rules'])

      // 3. after() hook failure throws 422 in named bag, skips passedValidation
      trace.length = 0
      const badAfter = new OrderRequest({ email: '  USER@Example.COM ', qty: 5 }, { failAfter: true })
      await expect(badAfter.validate()).rejects.toMatchObject({ status: 422 })
      expect(trace).toEqual(['authorize', 'prepare', 'rules', 'after'])
      expect(getErrors('checkout').some(e => e.message === 'Insufficient inventory')).toBe(true)

      // 4. Success runs all stages, then a subsequent failed validate() on the same instance clears stale validatedData!
      trace.length = 0
      const good = new OrderRequest({ email: '  ADA@Example.COM ', qty: 3 })
      const data = await good.validate()
      expect(data).toEqual({ email: 'ada@example.com', qty: 3 })
      expect(trace).toEqual(['authorize', 'prepare', 'rules', 'after', 'passed'])

      await expect(good.validate({ email: 'bad', qty: 0 })).rejects.toMatchObject({ status: 422 })
      expect(() => good.validated()).toThrow(/has not been validated/)
      expect(() => good.safe()).toThrow(/has not been validated/)
    })

    test('ValidatedInput isolates mutations, respects own properties, and preserves falsy values in get()', () => {
      const safe = new ValidatedInput<{ count: number, flag: boolean, label: string, empty: null, missing?: string }>({
        count: 0,
        flag: false,
        label: '',
        empty: null,
        missing: undefined,
      })

      expect(safe.get('count', 99)).toBe(0)
      expect(safe.get('flag', true)).toBe(false)
      expect(safe.get('label', 'fallback')).toBe('')
      expect(safe.get('empty', 'fallback' as any)).toBeNull()
      expect(safe.get('missing', 'fallback')).toBe('fallback')
      expect(safe.has('toString')).toBe(false)
      expect(safe.has('count')).toBe(true)

      // Mutations to returned clones do not affect ValidatedInput
      const copy = safe.all()
      copy.count = 999
      expect(safe.get('count')).toBe(0)

      expect(safe.only(['count', 'flag'])).toEqual({ count: 0, flag: false })
      expect(safe.except(['empty', 'missing'])).toEqual({ count: 0, flag: false, label: '' })
      const merged = safe.merge({ role: 'admin' })
      expect(merged.get('role')).toBe('admin')
      expect(safe.has('role')).toBe(false)
      expect(safe.toJSON()).toEqual(safe.all())
    })

    test('gatherRequestInput rejects non-objects, array JSON bodies, invalid URLs, unsupported content types, and respects source: data', async () => {
      await expect(gatherRequestInput(null as any)).rejects.toMatchObject({ status: 422 })
      await expect(gatherRequestInput({ url: '://not-a-url' }, { source: 'request' })).rejects.toMatchObject({ status: 422 })

      // Array JSON body rejected
      const arrReq = new Request('https://example.com/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '[1, 2, 3]',
      })
      await expect(gatherRequestInput(arrReq)).rejects.toMatchObject({ status: 422 })

      // Unsupported media type rejected
      const xmlReq = new Request('https://example.com/api', {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: '<root/>',
      })
      await expect(gatherRequestInput(xmlReq)).rejects.toMatchObject({ status: 422 })

      // Plain data object that happens to have an `all` property treated as data when source: 'data'
      const dataWithAll = { all: () => ({ wrong: true }), name: 'Ada' }
      const gathered = await gatherRequestInput(dataWithAll, { source: 'data' })
      expect(gathered.name).toBe('Ada')

      // validateWithBag isolates errors by bag name
      await expect(validateWithBag('checkout', { email: 'bad' }, { email: schema.string().email() })).rejects.toMatchObject({ status: 422 })
      expect(getErrors('checkout')).toHaveLength(1)
      expect(getErrors('default')).toHaveLength(0)

      // validate() rejects arrays
      await expect(validate([] as any, { a: schema.string() })).rejects.toMatchObject({ status: 422 })
    })
  })

  describe('Rule.unique / Rule.exists & primitive type guards', () => {
    test('DB rules build exact specs, allow local runner override, skip empty values, and check 0/false', async () => {
      const capturedSpecs: unknown[] = []
      const localRunner = async (spec: unknown) => {
        capturedSpecs.push(spec)
        return false
      }

      const unique = Rule.unique('users', 'email')
        .ignore(42, 'uuid')
        .where(s => s.where('tenant_id', 7).whereNot('status', 'archived').whereNull('banned_at').whereNotNull('verified_at').withoutTrashed())
        .using(localRunner)

      // Empty values skip DB lookup
      expect((await unique.validateAsync('')).valid).toBe(true)
      expect((await unique.validateAsync(null)).valid).toBe(true)
      expect((await unique.validateAsync(undefined)).valid).toBe(true)
      expect(capturedSpecs).toHaveLength(0)

      // Falsy-but-present values (0, false) DO trigger DB lookup
      expect((await unique.validateAsync(0)).valid).toBe(true)
      expect((await unique.validateAsync(false)).valid).toBe(true)
      expect(capturedSpecs).toHaveLength(2)
      expect(capturedSpecs[0]).toEqual({
        kind: 'unique',
        table: 'users',
        column: 'email',
        value: 0,
        ignore: { id: 42, idColumn: 'uuid' },
        conditions: [
          { type: 'eq', column: 'tenant_id', value: 7 },
          { type: 'neq', column: 'status', value: 'archived' },
          { type: 'null', column: 'banned_at' },
          { type: 'notNull', column: 'verified_at' },
          { type: 'null', column: 'deleted_at' },
        ],
      })

      // ExistsRule with custom message fails when runner returns false
      const exists = Rule.exists('categories').using(async () => false).message('Category missing')
      const res = await exists.validateAsync(99, 'category_id')
      expect(res.valid).toBe(false)
      expect((res.errors as Array<{ message: string }>)[0]!.message).toBe('Category missing')
    })

    test('primitive type guards handle NaN, Infinity, arrays, null-prototype objects, and null/undefined boundaries', () => {
      expect(isString('')).toBe(true)
      expect(isString(new String('x'))).toBe(false)
      expect(isNumber(0)).toBe(true)
      expect(isNumber(Number.POSITIVE_INFINITY)).toBe(true)
      expect(isNumber(Number.NaN)).toBe(false)
      expect(isBoolean(false)).toBe(true)
      expect(isBoolean(0)).toBe(false)
      expect(isObject(Object.create(null))).toBe(true)
      expect(isObject(null)).toBe(false)
      expect(isObject([])).toBe(false)
      expect(isArray([])).toBe(true)
      expect(isArray({})).toBe(false)
      expect(isFunction(() => {})).toBe(true)
      expect(isUndefined(undefined)).toBe(true)
      expect(isUndefined(null)).toBe(false)
      expect(isNull(null)).toBe(true)
      expect(isNull(undefined)).toBe(false)
      expect(isNullOrUndefined(null)).toBe(true)
      expect(isNullOrUndefined(undefined)).toBe(true)
      expect(isNullOrUndefined('')).toBe(false)
      expect(isNullOrUndefined(0)).toBe(false)
    })
  })
})

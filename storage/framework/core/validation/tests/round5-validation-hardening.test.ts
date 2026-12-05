import { afterEach, describe, expect, test } from 'bun:test'
import {
  exists,
  objectWithContext,
  Rule,
  schema,
  unique,
  validateObjectWithContext,
} from '../src'

afterEach(() => {
  Rule.useDatabaseRunner(null)
})

describe('@stacksjs/validation Round 5+6 security & correctness hardening', () => {
  describe('Rule.unique().ignore(undefined | null) & SQL identifier validation', () => {
    test('skips ignore clause when ignore(undefined) or ignore(null) is called so duplicates still fail', async () => {
      const seenSpecs: Array<{ ignore: unknown }> = []
      Rule.useDatabaseRunner(async (spec) => {
        seenSpecs.push({ ignore: spec.ignore })
        // Simulates SQL WHERE email = ? (AND id != ? if ignore is present)
        if (spec.ignore !== undefined && (spec.ignore.id === undefined || spec.ignore.id === null)) {
          // In real SQL, `id != NULL` evaluates to UNKNOWN -> 0 rows -> false bypass!
          return false
        }
        return spec.value === 'taken@example.com'
      })

      const resUndef = await validateObjectWithContext(
        { email: [schema.string().required().email(), Rule.unique('users', 'email').ignore(undefined)] },
        { email: 'taken@example.com' },
      )
      expect(resUndef.valid).toBe(false)
      expect(seenSpecs[0]?.ignore).toBeUndefined()

      const resNull = await validateObjectWithContext(
        { email: [schema.string().required().email(), Rule.unique('users', 'email').ignore(null)] },
        { email: 'taken@example.com' },
      )
      expect(resNull.valid).toBe(false)
      expect(seenSpecs[1]?.ignore).toBeUndefined()

      // Concrete ID still populates ignore cleanly
      const specWithId = Rule.unique('users', 'email').ignore(42, 'user_id').buildSpec('a@b.com')
      expect(specWithId.ignore).toEqual({ id: 42, idColumn: 'user_id' })
    })

    test('blocks SQL injection in table, column, ignore idColumn, and condition columns', () => {
      expect(() => Rule.unique('users; DROP TABLE users--')).toThrow()
      expect(() => Rule.unique('users', 'email OR 1=1')).toThrow()
      expect(() => Rule.unique('users', 'email').ignore(1, 'id; --')).toThrow()
      expect(() => Rule.unique('users', 'email').where('tenant_id; --', 1)).toThrow()
      expect(() => Rule.unique('users', 'email').whereNot('role --', 'admin')).toThrow()
      expect(() => Rule.unique('users', 'email').whereNull('deleted_at;')).toThrow()
      expect(() => Rule.unique('users', 'email').whereNotNull('verified_at;')).toThrow()
      expect(() => Rule.exists('users" OR "1"="1')).toThrow()
      expect(() => Rule.unique('__proto__')).toThrow()
      expect(() => unique('users; DROP TABLE x', 'email')).toThrow()
      expect(() => unique('users', 'email; --')).toThrow()
      expect(() => exists('users; --', 'id')).toThrow()
    })
  })

  describe('schema.number / float / double / decimal finite enforcement', () => {
    test('rejects Infinity, -Infinity, and NaN while accepting finite numbers', () => {
      const factories = [
        () => schema.number(),
        () => schema.float(),
        () => schema.double(),
        () => schema.decimal(),
      ]

      for (const make of factories) {
        const validator = make()
        expect(validator.validate(Number.POSITIVE_INFINITY).valid).toBe(false)
        expect(validator.validate(Number.NEGATIVE_INFINITY).valid).toBe(false)
        expect(validator.validate(Number.NaN).valid).toBe(false)
        expect(validator.validate(0).valid).toBe(true)
        expect(validator.validate(42.5).valid).toBe(true)
        expect(validator.validate(-123.45).valid).toBe(true)
      }

      // Chained constraints still reject Infinity
      expect(schema.number().required().min(0).validate(Number.POSITIVE_INFINITY).valid).toBe(false)
      expect(schema.number().optional().validate(undefined).valid).toBe(true)
    })
  })

  describe('wildcard & nested array validation bypasses', () => {
    test('rejects non-array values when wildcard * expects an array', () => {
      const validator = objectWithContext({
        'tags.*': schema.string().min(2),
        'items.*.email': schema.string().required().email(),
      })

      const badTags = validator.validate({ tags: 'not-an-array', items: [{ email: 'a@b.com' }] } as any)
      expect(badTags.valid).toBe(false)
      expect((badTags.errors as Record<string, unknown>).tags).toBeDefined()

      const badItems = validator.validate({ tags: ['ok'], items: { email: 'a@b.com' } } as any)
      expect(badItems.valid).toBe(false)
      expect((badItems.errors as Record<string, unknown>).items).toBeDefined()

      const badNestedWildcard = objectWithContext({
        'items.*.tags.*': schema.string().required(),
      }).validate({ items: [{ tags: 'nope' }] } as any)
      expect(badNestedWildcard.valid).toBe(false)
      expect((badNestedWildcard.errors as Record<string, unknown>)['items.0.tags']).toBeDefined()
    })

    test('rejects missing/null non-leaf nested segments for required wildcard and dot rules while allowing optional rules', () => {
      const deepRequired = objectWithContext({
        'items.*.meta.email': schema.string().required().email(),
        'user.profile.name': schema.string().required(),
      })

      const res1 = deepRequired.validate({
        items: [null, 'primitive', { meta: null }, { meta: 'str' }],
        user: null,
      } as any)
      expect(res1.valid).toBe(false)
      const errs = res1.errors as Record<string, unknown>
      expect(errs['items.0.meta.email']).toBeDefined()
      expect(errs['items.1.meta.email']).toBeDefined()
      expect(errs['items.2.meta.email']).toBeDefined()
      expect(errs['items.3.meta.email']).toBeDefined()
      expect(errs['user.profile.name']).toBeDefined()

      // Missing top-level array for required wildcard rule fails
      const missingArray = objectWithContext({
        'items.*.email': schema.string().required().email(),
      }).validate({} as any)
      expect(missingArray.valid).toBe(false)

      // Optional wildcard rule on missing array passes
      const optionalMissing = objectWithContext({
        'items.*.email': schema.string().email(),
      }).validate({} as any)
      expect(optionalMissing.valid).toBe(true)
    })

    test('runs async file MIME sniffing and async DB rules inside schema.array().each(...)', async () => {
      class FakeUpload {
        constructor(
          public name: string,
          public mimeType: string,
          public buffer: Uint8Array,
        ) {}

        get size(): number {
          return this.buffer.byteLength
        }
      }

      // Spoofed PNG file: declares image/png header but contains plain HTML bytes!
      const spoofedFile = new FakeUpload(
        'evil.png',
        'image/png',
        new TextEncoder().encode('<html><script>alert(1)</script></html>'),
      )
      // Real PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
      const validPng = new FakeUpload(
        'good.png',
        'image/png',
        new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]),
      )

      const uploadSchema = schema.object({
        attachments: schema.array().each(schema.file().mime(['image/png']) as any),
      })

      const badUpload = await uploadSchema.validateAsync({
        attachments: [validPng, spoofedFile],
      })
      expect(badUpload.valid).toBe(false)
      expect((badUpload.errors as Record<string, unknown>)['attachments.1']).toBeDefined()
      expect((badUpload.errors as Record<string, unknown>)['attachments.0']).toBeUndefined()

      const goodUpload = await uploadSchema.validateAsync({
        attachments: [validPng],
      })
      expect(goodUpload.valid).toBe(true)

      // Also verify async DB rule inside nested schema.array().each(schema.object(...))
      Rule.useDatabaseRunner(async spec => spec.value === 'taken@example.com')
      const nestedSchema = schema.object({
        invites: schema.array().each(schema.object({
          email: [schema.string().required().email(), Rule.unique('users', 'email')],
        })),
      })
      const nestedRes = await nestedSchema.validateAsync({
        invites: [
          { email: 'free@example.com' },
          { email: 'taken@example.com' },
        ],
      })
      expect(nestedRes.valid).toBe(false)
      expect((nestedRes.errors as Record<string, unknown>)['invites.1.email']).toBeDefined()
      expect((nestedRes.errors as Record<string, unknown>)['invites.0.email']).toBeUndefined()
    })
  })
})

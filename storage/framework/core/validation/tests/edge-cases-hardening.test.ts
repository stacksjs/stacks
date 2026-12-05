import { HttpError } from '@stacksjs/error-handling/http-error'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  checkHibpUncompromised,
  clearErrors,
  getErrorBags,
  getErrors,
  hasErrors,
  InputValidationError,
  objectWithContext,
  parseArrayInput,
  parseBooleanInput,
  parseEnumInput,
  parseEnumListInput,
  parseNumberInput,
  parseObjectInput,
  parsePositiveId,
  parsePositiveIdListInput,
  parseTextInput,
  Password,
  positiveIdOrNull,
  reportError,
  schema,
  shouldApplyConditional,
  storedBoolean,
  validate,
  validateModelInput,
  withValidationContext,
} from '../src'
import { file } from '../src/schema'

class FakeUploadedFile {
  size: number
  mimetype?: string
  mimeType?: string
  originalName?: string
  name?: string
  buffer?: Uint8Array

  constructor(opts: {
    size: number
    mimetype?: string
    mimeType?: string
    originalName?: string
    name?: string
    buffer?: Uint8Array
  }) {
    this.size = opts.size
    this.mimetype = opts.mimetype
    this.mimeType = opts.mimeType
    this.originalName = opts.originalName
    this.name = opts.name
    this.buffer = opts.buffer
  }
}

afterEach(() => {
  clearErrors()
  Password.resetDefaults()
  Password.useRangeFetcher(null)
  Password.useUncompromisedVerifier(null)
})

describe('@stacksjs/validation round-2 hardening edge cases', () => {
  describe('nested wildcards, dot-path .when(), and per-rule custom messages', () => {
    test('supports nested 2D array wildcards (items.*.tags.*) and preserves per-rule custom messages on required wildcard fields', async () => {
      const ok = await validate(
        {
          items: [
            { email: 'a@example.com', tags: ['news', 'tech'] },
            { email: 'b@example.com', tags: ['art'] },
          ],
        },
        {
          'items.*.email': {
            rule: schema.string().required().email(),
            message: {
              email: 'Row email must be a real email address',
              required: 'Row email is missing',
            },
          },
          'items.*.tags.*': {
            rule: schema.string().required().min(2),
            message: {
              min: 'Each tag must be at least 2 chars',
            },
          },
        },
      )
      expect(ok).toEqual({
        items: [
          { email: 'a@example.com', tags: ['news', 'tech'] },
          { email: 'b@example.com', tags: ['art'] },
        ],
      })

      // Regression: required wildcard field failing a non-required rule (email / min)
      // must resolve the nested value so per-rule custom messages apply instead of being dropped!
      try {
        await validate(
          {
            items: [
              { email: 'not-an-email', tags: ['ok', 'x'] },
              { email: '', tags: ['valid'] },
            ],
          },
          {
            'items.*.email': {
              rule: schema.string().required().email(),
              message: {
                email: 'Row email must be a real email address',
                required: 'Row email is missing',
              },
            },
            'items.*.tags.*': {
              rule: schema.string().required().min(2),
              message: {
                min: 'Each tag must be at least 2 chars',
              },
            },
          },
        )
        throw new Error('Expected validation failure')
      }
      catch (err) {
        expect(err).toBeInstanceOf(HttpError)
        const errors = (err as unknown as { details?: { errors?: Record<string, string[]> } }).details?.errors
        expect(errors?.['items.0.email']).toEqual(['Row email must be a real email address'])
        expect(errors?.['items.1.email']).toEqual(['Row email is missing'])
        expect(errors?.['items.0.tags.1']).toEqual(['Each tag must be at least 2 chars'])
      }
    })

    test('.when() supports nested dot-path sibling lookups and stays safe against prototype keys', () => {
      const form = objectWithContext({
        shipping: schema.object({
          country: schema.string().required(),
        }),
        postalCode: schema.string().optional().when('shipping.country', 'US', v => v.required().min(5)),
      })

      expect(form.validate({ shipping: { country: 'US' }, postalCode: '123' } as any).valid).toBe(false)
      expect(form.validate({ shipping: { country: 'US' }, postalCode: '94107' } as any).valid).toBe(true)
      expect(form.validate({ shipping: { country: 'IE' } } as any).valid).toBe(true)

      // Prototype keys via dot-path must never match
      expect(shouldApplyConditional({
        field: 'shipping.constructor',
        match: (v: unknown) => v !== undefined,
        refine: v => v,
      }, { shipping: {} })).toBe(false)
    })

    test('attribute label replacement protects against prototype keys and $-pattern corruption in labels', async () => {
      try {
        await validate(
          { price: 'not-a-number', toString: '' },
          {
            price: {
              rule: schema.number().required(),
              message: 'The price must be numeric.',
            },
            toString: {
              rule: schema.string().required(),
              message: 'The :attribute field is required.',
            },
          },
          {
            // Label with $&, $$, $1 must be inserted literally, not expanded by String.prototype.replace!
            attributes: { price: 'price ($& / $$ / $1)' },
          },
        )
        throw new Error('Expected 422')
      }
      catch (err) {
        expect(err).toBeInstanceOf(HttpError)
        const errs = getErrors()
        const priceErr = errs.find(e => e.field === 'price')
        const toStringErr = errs.find(e => e.field === 'toString')
        expect(priceErr?.message).toBe('The price ($& / $$ / $1) must be numeric.')
        // Must NOT substitute Function.prototype.toString!
        expect(toStringErr?.message).toBe('The :attribute field is required.')
        expect(toStringErr?.message).not.toContain('native code')
      }
    })
  })

  describe('Password Unicode surrogate-pair lengths & HIBP threshold safety', () => {
    test('counts Unicode code points instead of UTF-16 code units for min and max', () => {
      // 2 emoji = 4 UTF-16 units, only 2 code points -> must FAIL min(4)
      expect(Password.min(4).validate('🔐🔑').valid).toBe(false)
      // 4 code points (including 1 astral emoji = 5 UTF-16 units) -> must PASS min(4) and max(4)
      expect(Password.min(4).max(4).validate('A1!🔐').valid).toBe(true)
      expect(Password.max(3).validate('A1!🔐').valid).toBe(false)
    })

    test('checkHibpUncompromised rejects negative, float, and NaN thresholds instead of failing open', async () => {
      const dummyFetch = async () => '1E4C9B93F3F0682250B6CF8331B7EE68FD8:100'
      for (const badThreshold of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await expect(checkHibpUncompromised('password', badThreshold, dummyFetch)).rejects.toThrow(RangeError)
      }
    })
  })

  describe('date, timestamp, and numeric boundary validation', () => {
    test('schema.date() and schema.timestamp() enforce real calendar leap years and reject impossible times/offsets', () => {
      const d = schema.date().required()
      expect(d.validate('2024-02-29').valid).toBe(true) // leap year
      expect(d.validate('2026-02-29').valid).toBe(false) // non-leap year
      expect(d.validate('2000-02-29').valid).toBe(true) // divisible by 400
      expect(d.validate('1900-02-29').valid).toBe(false) // divisible by 100, not 400
      expect(d.validate('2026-04-31').valid).toBe(false)
      expect(d.validate(new Date('invalid')).valid).toBe(false)

      const ts = schema.timestamp().required()
      expect(ts.validate('2024-02-29 23:59:59').valid).toBe(true)
      expect(ts.validate('2024-02-29T24:00:00Z').valid).toBe(true)
      expect(ts.validate('2024-02-29T24:00:01Z').valid).toBe(false)
      expect(ts.validate('2024-02-29T24:00:00.001Z').valid).toBe(false)
      expect(ts.validate('2024-02-29T12:00:00+25:00').valid).toBe(false)
      expect(ts.validate('2024-02-29T12:00:00+00:60').valid).toBe(false)
      expect(ts.validate('2026-02-29T12:00:00Z').valid).toBe(false)
      expect(ts.validate(Number.NaN).valid).toBe(false)
      expect(ts.validate(Number.POSITIVE_INFINITY).valid).toBe(false)
      expect(ts.validate(-1).valid).toBe(false)
      expect(ts.validate(0).valid).toBe(true)
    })

    test('input parsers handle NaN, Infinity, -0, hex/octal rejection, surrogate text lengths, and prototype-safe objects', () => {
      // parseNumberInput normalizes -0 to +0 and rejects hex/octal/binary/non-finite/unsafe integers
      const zeroFromNeg = parseNumberInput(-0, 'amount', 0, 10)
      expect(Object.is(zeroFromNeg, 0)).toBe(true)
      const zeroFromStr = parseNumberInput('-0', 'amount', 0, 10)
      expect(Object.is(zeroFromStr, 0)).toBe(true)

      for (const bad of ['0x10', '0b11', '0o7', '   ', 'NaN', 'Infinity', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20]) {
        expect(() => parseNumberInput(bad, 'amount', -Infinity, Infinity)).toThrow(InputValidationError)
      }
      expect(() => parseNumberInput(1.5, 'count', 0, 10, true)).toThrow(InputValidationError)
      expect(() => parseNumberInput(5, 'x', 10, 1)).toThrow(RangeError)
      expect(() => parseNumberInput(5, 'x', Number.NaN, 10)).toThrow(RangeError)
      expect(() => parseNumberInput(5, 'x', Infinity, Infinity)).toThrow(RangeError)

      // parsePositiveId rejects 0, negatives, floats, hex, sci notation, unsafe ints
      for (const badId of [0, -1, 1.5, '0', '-5', '0x10', '1e3', '+3', Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
        expect(() => parsePositiveId(badId)).toThrow(InputValidationError)
        expect(positiveIdOrNull(badId)).toBeNull()
      }
      expect(parsePositiveId('  42  ')).toBe(42)

      // parseTextInput counts Unicode code points, not UTF-16 units
      expect(parseTextInput('🚀🌟🎉', 'bio', true, 3)).toBe('🚀🌟🎉')
      expect(() => parseTextInput('🚀🌟🎉🔥', 'bio', true, 3)).toThrow(InputValidationError)
      expect(() => parseTextInput('   ', 'bio', true, 10)).toThrow(InputValidationError)
      expect(parseTextInput('   ', 'bio', false, 10)).toBeNull()

      // parseBooleanInput & storedBoolean
      expect(parseBooleanInput('on', 'agree')).toBe(true)
      expect(parseBooleanInput('off', 'agree')).toBe(false)
      expect(parseBooleanInput(undefined, 'agree')).toBeUndefined()
      expect(() => parseBooleanInput('yes', 'agree')).toThrow(InputValidationError)
      expect(storedBoolean('corrupt', true)).toBe(true)
      expect(storedBoolean(null, false)).toBe(false)

      // parseEnumInput / parseEnumListInput / parsePositiveIdListInput / parseObjectInput / parseArrayInput
      expect(parseEnumInput('open', 'status', ['open', 'closed'] as const)).toBe('open')
      expect(() => parseEnumInput('OPEN', 'status', ['open', 'closed'] as const)).toThrow(InputValidationError)
      expect(parseEnumListInput(['a', 'a', 'b'], 'tags', ['a', 'b', 'c'] as const, 2, 5)).toEqual(['a', 'b'])
      // Duplicates collapsing below minItems must fail
      expect(() => parseEnumListInput(['a', 'a'], 'tags', ['a', 'b'] as const, 2, 5)).toThrow(InputValidationError)
      expect(parsePositiveIdListInput([1, '2', 1], 'ids', 2, 5)).toEqual([1, 2])
      expect(() => parsePositiveIdListInput([1, 1], 'ids', 2, 5)).toThrow(InputValidationError)
      expect(() => parseObjectInput(new Date(), 'meta')).toThrow(InputValidationError)
      expect(() => parseObjectInput([], 'meta')).toThrow(InputValidationError)
      expect(parseObjectInput(Object.create(null), 'meta')).toEqual({})
      expect(() => parseArrayInput('not-arr', 'list', 0, 5)).toThrow(InputValidationError)

      // validateModelInput handles camelCase/snake_case alias sync and conditionals
      const fakeModel = {
        getDefinition: () => ({
          attributes: {
            displayName: { validation: { rule: schema.string().min(3) } },
          },
        }),
      }
      expect(() => validateModelInput(fakeModel, { display_name: 'ab' })).toThrow(InputValidationError)
      expect(() => validateModelInput(fakeModel, { display_name: 'abc' })).not.toThrow()
    })
  })

  describe('FileValidator dotfiles, boundaries & magic-byte spoofing', () => {
    test('rejects dotfiles in nested directories as having no extension and enforces exact byte caps', () => {
      const extRule = file().required().extensions(['.env', 'png'])

      // Path-prefixed dotfiles must NOT match .env extension!
      expect(extRule.validate(new FakeUploadedFile({ size: 10, mimetype: 'text/plain', originalName: 'config/.env' })).valid).toBe(false)
      expect(extRule.validate(new FakeUploadedFile({ size: 10, mimetype: 'text/plain', originalName: 'config\\.env' })).valid).toBe(false)
      expect(extRule.validate(new FakeUploadedFile({ size: 10, mimetype: 'text/plain', originalName: '.env' })).valid).toBe(false)
      expect(extRule.validate(new FakeUploadedFile({ size: 10, mimetype: 'image/png', originalName: 'dir/photo.PNG' })).valid).toBe(true)

      // Plain object spoof (e.g. JSON body) rejected even with matching shape
      expect(file().required().validate({ size: 10, mimetype: 'image/png', originalName: 'a.png' }).valid).toBe(false)
      // Negative / unsafe size rejected
      expect(file().validate(new FakeUploadedFile({ size: -1, mimetype: 'image/png' })).valid).toBe(false)
      expect(file().validate(new FakeUploadedFile({ size: 1.5, mimetype: 'image/png' })).valid).toBe(false)

      // Exact minBytes / maxBytes boundaries
      const bounded = file().minBytes(5).maxBytes(10)
      expect(bounded.validate(new FakeUploadedFile({ size: 4 })).valid).toBe(false)
      expect(bounded.validate(new FakeUploadedFile({ size: 5 })).valid).toBe(true)
      expect(bounded.validate(new FakeUploadedFile({ size: 10 })).valid).toBe(true)
      expect(bounded.validate(new FakeUploadedFile({ size: 11 })).valid).toBe(false)
      expect(() => file().maxBytes(-1)).toThrow(RangeError)
      expect(() => file().minBytes(Number.NaN)).toThrow(RangeError)

      // SVG is excluded from .image() by default
      expect(file().image().validate(new FakeUploadedFile({ size: 10, mimetype: 'image/svg+xml' })).valid).toBe(false)
    })

    test('async mime() rejects text bytes spoofing image/png and accepts real PNG magic bytes', async () => {
      const rule = file().required().mime(['image/png'])
      const spoof = new FakeUploadedFile({
        size: 16,
        mimetype: 'image/png',
        originalName: 'evil.png',
        buffer: new TextEncoder().encode('<script>alert(1)</script>'),
      })
      const spoofRes = await rule.validateAsync!(spoof)
      expect(spoofRes.valid).toBe(false)

      const realPng = new FakeUploadedFile({
        size: 16,
        mimetype: 'image/png',
        originalName: 'ok.png',
        buffer: new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0]),
      })
      const pngRes = await rule.validateAsync!(realPng)
      expect(pngRes.valid).toBe(true)
    })
  })

  describe('withValidationContext concurrent async error-bag isolation', () => {
    test('isolates error bags across concurrent async tasks', async () => {
      const [bagA, bagB] = await Promise.all([
        withValidationContext(async () => {
          reportError([{ field: 'a', message: 'err-a', value: '1' }], 'formA')
          await Bun.sleep(10)
          expect(hasErrors('formA')).toBe(true)
          expect(hasErrors('formB')).toBe(false)
          return getErrorBags()
        }),
        withValidationContext(async () => {
          reportError([{ field: 'b', message: 'err-b', value: '2' }], 'formB')
          await Bun.sleep(5)
          expect(hasErrors('formB')).toBe(true)
          expect(hasErrors('formA')).toBe(false)
          return getErrorBags()
        }),
      ])

      expect(Object.keys(bagA)).toContain('formA')
      expect(Object.keys(bagA)).not.toContain('formB')
      expect(Object.keys(bagB)).toContain('formB')
      expect(Object.keys(bagB)).not.toContain('formA')
    })
  })
})

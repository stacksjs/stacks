/**
 * stacksjs/stacks#3586. `schema.object(...).strict()` was declared in the
 * types and missing at runtime: Stacks' `schema.object` is its own
 * context-aware validator, which had not kept up with ts-validation's
 * `ObjectValidator`, so a validator could not refuse unknown keys.
 */

import { describe, expect, test } from 'bun:test'
import * as upstream from '@stacksjs/ts-validation'
import { schema } from '../src/runtime'

describe('schema.object().strict()', () => {
  test('refuses keys the shape does not declare, naming each one', () => {
    const result = schema.object({ slug: schema.string() }).strict().validate({ slug: 'berlin', extra: 1, other: true } as never)

    expect(result.valid).toBe(false)
    expect(Object.keys(result.errors).sort()).toEqual(['extra', 'other'])
    expect((result.errors as Record<string, Array<{ message: string }>>).extra?.[0]?.message).toBe('extra is not an allowed field')
  })

  test('accepts an object with only declared keys, and returns it', () => {
    const result = schema.object({ slug: schema.string(), rank: schema.number().optional() }).strict().validate({ slug: 'berlin' })

    expect(result.valid).toBe(true)
    expect((result as { value?: unknown }).value).toEqual({ slug: 'berlin' })
  })

  test('is off by default and with strict(false)', () => {
    expect(schema.object({ slug: schema.string() }).validate({ slug: 'a', extra: 1 } as never).valid).toBe(true)
    expect(schema.object({ slug: schema.string() }).strict().strict(false).validate({ slug: 'a', extra: 1 } as never).valid).toBe(true)
  })

  test('applies inside a nested shape, under the nested key', () => {
    const result = schema.object({
      area: schema.object({ code: schema.string() }).strict(),
    }).validate({ area: { code: 'DE', name: 'Germany' } } as never)

    expect(result.valid).toBe(false)
    expect(Object.keys(result.errors)).toEqual(['area.name'])
  })

  test('reports field errors and unknown keys together', () => {
    const result = schema.object({ slug: schema.string().min(3) }).strict().validate({ slug: 'a', extra: 1 } as never)

    expect(Object.keys(result.errors).sort()).toEqual(['extra', 'slug'])
  })
})

describe('schema.object().custom()', () => {
  test('runs a whole-object rule once the fields pass', () => {
    const range = schema.object({ from: schema.number(), to: schema.number() })
      .custom(value => value.from <= value.to, 'from must not be after to')

    expect(range.validate({ from: 1, to: 2 }).valid).toBe(true)
    const result = range.validate({ from: 3, to: 2 })
    expect(result.valid).toBe(false)
    expect((result.errors as Record<string, Array<{ message: string }>>).object?.[0]?.message).toBe('from must not be after to')
  })
})

/** Every public method of a validator, own and inherited. */
function methods(validator: object): string[] {
  const names = new Set<string>()
  for (let proto: object | null = validator; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== 'constructor' && typeof (validator as Record<string, unknown>)[name] === 'function')
        names.add(name)
    }
  }
  return [...names].sort()
}

describe('the runtime keeps up with the validators it stands in for', () => {
  // `schema` replaces some of ts-validation's factories with its own (object,
  // file, the conditional wrappers). A method the upstream validator has and
  // the replacement lacks type-checks through the shared interface and fails
  // only when called, which is how `strict()` went missing.
  const factories: Record<string, (s: any) => object> = {
    object: s => s.object({ slug: s.string() }),
    string: s => s.string(),
    number: s => s.number(),
    boolean: s => s.boolean(),
    array: s => s.array(),
    enum: s => s.enum(['a', 'b']),
    date: s => s.date(),
  }

  for (const [name, make] of Object.entries(factories)) {
    test(`schema.${name}() has every method ts-validation's ${name}() has`, () => {
      const theirs = methods(make((upstream as any).v))
      const ours = new Set(methods(make(schema)))
      expect(theirs.filter(method => !ours.has(method))).toEqual([])
    })
  }
})

import { afterEach, describe, expect, it } from 'bun:test'
import type { DbRuleQuerySpec } from '../src'
import {
  objectWithContext,
  Rule,
  schema,
  validate,
  validateObjectWithContext,
} from '../src'

afterEach(() => {
  Rule.useDatabaseRunner(null)
})

describe('Chainable DB Rules (Rule.unique & Rule.exists)', () => {
  it('captures table, column, ignore, where, whereNot, whereNull, whereNotNull, withoutTrashed and executes via validate()', async () => {
    const queries: DbRuleQuerySpec[] = []
    const rows = [
      { id: 1, email: 'alice@example.com', tenant_id: 10, role: 'member', deleted_at: null, verified_at: '2026-01-01' },
      { id: 2, email: 'deleted@example.com', tenant_id: 10, role: 'member', deleted_at: '2026-02-01', verified_at: null },
      { id: 3, email: 'other-tenant@example.com', tenant_id: 20, role: 'admin', deleted_at: null, verified_at: '2026-01-01' },
    ]

    Rule.useDatabaseRunner(async (spec) => {
      queries.push(spec)
      return rows.some((row: Record<string, unknown>) => {
        if (row[spec.column] !== spec.value) return false
        if (spec.ignore && row[spec.ignore.idColumn] === spec.ignore.id) return false
        for (const cond of spec.conditions) {
          if (cond.type === 'eq' && row[cond.column] !== cond.value) return false
          if (cond.type === 'neq' && row[cond.column] === cond.value) return false
          if (cond.type === 'null' && row[cond.column] !== null) return false
          if (cond.type === 'notNull' && row[cond.column] === null) return false
        }
        return true
      })
    })

    // Duplicate email in same tenant fails
    let caught: any
    try {
      await validate(
        { email: 'alice@example.com' },
        {
          email: [
            schema.string().required().email(),
            Rule.unique('users', 'email')
              .where('tenant_id', 10)
              .whereNot('role', 'superadmin')
              .whereNotNull('verified_at')
              .withoutTrashed(),
          ],
        },
      )
    }
    catch (err) {
      caught = err
    }
    expect(caught?.status).toBe(422)
    expect(caught?.details?.errors?.email?.[0]).toContain('email')
    expect(queries[0]).toEqual({
      kind: 'unique',
      table: 'users',
      column: 'email',
      value: 'alice@example.com',
      ignore: undefined,
      conditions: [
        { type: 'eq', column: 'tenant_id', value: 10 },
        { type: 'neq', column: 'role', value: 'superadmin' },
        { type: 'notNull', column: 'verified_at' },
        { type: 'null', column: 'deleted_at' },
      ],
    })

    // Ignoring own ID passes
    const updated = await validate(
      { email: 'alice@example.com' },
      {
        email: [
          schema.string().required().email(),
          Rule.unique('users', 'email').ignore(1).where('tenant_id', 10).withoutTrashed(),
        ],
      },
    )
    expect(updated).toEqual({ email: 'alice@example.com' })

    // Soft-deleted row does not collide when withoutTrashed() is applied
    const recycled = await validate(
      { email: 'deleted@example.com' },
      {
        email: Rule.unique('users').where(q => q.where('tenant_id', 10).whereNull('deleted_at')),
      },
    )
    expect(recycled).toEqual({ email: 'deleted@example.com' })
  })

  it('validates Rule.exists() with chainables and works via validateObjectWithContext()', async () => {
    const categories = [
      { id: 5, slug: 'tech', active: true, deleted_at: null },
      { id: 6, slug: 'archived', active: false, deleted_at: '2026-01-01' },
    ]

    Rule.useDatabaseRunner(async (spec) => {
      return categories.some((row: Record<string, unknown>) => {
        if (row[spec.column] !== spec.value) return false
        for (const cond of spec.conditions) {
          if (cond.type === 'eq' && row[cond.column] !== cond.value) return false
          if (cond.type === 'neq' && row[cond.column] === cond.value) return false
          if (cond.type === 'null' && row[cond.column] !== null) return false
          if (cond.type === 'notNull' && row[cond.column] === null) return false
        }
        return true
      })
    })

    const ok = await validateObjectWithContext(
      {
        category_id: [
          schema.number().required(),
          Rule.exists('categories', 'id').where('active', true).withoutTrashed(),
        ],
      },
      { category_id: 5 },
    )
    expect(ok.valid).toBe(true)

    const bad = await validateObjectWithContext(
      {
        category_id: [
          schema.number().required(),
          Rule.exists('categories', 'id').where('active', true).withoutTrashed(),
        ],
      },
      { category_id: 6 },
    )
    expect(bad.valid).toBe(false)
    expect((bad.errors as Record<string, { message: string }[]>).category_id?.[0]?.message).toContain('does not exist')
  })
})

describe('Dot-Wildcard Array Validation', () => {
  it('validates tags.* and items.*.email reporting per-index error keys', async () => {
    // Valid case
    const ok = await validate(
      {
        tags: ['ts', 'bun', 'stacks'],
        items: [
          { email: 'a@example.com', qty: 2 },
          { email: 'b@example.com', qty: 5 },
        ],
      },
      {
        'tags.*': schema.string().min(2),
        'items.*.email': schema.string().required().email(),
        'items.*.qty': schema.number().min(1),
      },
    )
    expect(ok).toEqual({
      tags: ['ts', 'bun', 'stacks'],
      items: [
        { email: 'a@example.com', qty: 2 },
        { email: 'b@example.com', qty: 5 },
      ],
    })

    // Failing elements report per-index keys
    let caught: any
    try {
      await validate(
        {
          tags: ['ok', 'x'],
          items: [
            { email: 'good@example.com' },
            { email: 'not-an-email' },
            { email: 'also-bad' },
          ],
        },
        {
          'tags.*': schema.string().min(2),
          'items.*.email': schema.string().required().email(),
        },
      )
    }
    catch (err) {
      caught = err
    }

    expect(caught?.status).toBe(422)
    expect(caught?.details?.errors['tags.1']).toBeDefined()
    expect(caught?.details?.errors['tags.0']).toBeUndefined()
    expect(caught?.details?.errors['items.1.email']).toBeDefined()
    expect(caught?.details?.errors['items.2.email']).toBeDefined()
    expect(caught?.details?.errors['items.0.email']).toBeUndefined()
  })

  it('supports async DB rules on dot-wildcard paths and strict() mode', async () => {
    const taken = new Set(['taken@example.com'])
    Rule.useDatabaseRunner(async spec => taken.has(String(spec.value)))

    let caught: any
    try {
      await validate(
        {
          items: [
            { email: 'free@example.com' },
            { email: 'taken@example.com' },
          ],
        },
        {
          'items.*.email': [schema.string().required().email(), Rule.unique('users', 'email')],
        },
      )
    }
    catch (err) {
      caught = err
    }

    expect(caught?.status).toBe(422)
    expect(caught?.details?.errors['items.1.email']?.[0]).toContain('already been taken')
    expect(caught?.details?.errors['items.0.email']).toBeUndefined()

    // Strict mode allows root keys covered by wildcard rules
    const strictSchema = objectWithContext({
      'tags.*': schema.string().min(2),
    }).strict()
    expect(strictSchema.validate({ tags: ['ab', 'cd'] } as any).valid).toBe(true)
    expect(strictSchema.validate({ tags: ['ab'], unknown: 1 } as any).valid).toBe(false)
  })
})

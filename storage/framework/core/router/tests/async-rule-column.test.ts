/**
 * `Rule.unique('users')` names no column because the field is the column. The
 * router called the rule without the field, so it asked for a column called
 * `value` and every such validation failed with a database error.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { Action } from '@stacksjs/actions'
import { Rule } from '@stacksjs/validation'
import { schema } from '@stacksjs/validation/runtime'
import { columnForField } from '../src/action-validation'
import { createStacksRouter } from '../src/stacks-router'

const asked: Array<{ table: string, column: string, value: unknown }> = []

afterEach(() => {
  Rule.useDatabaseRunner(null)
  asked.length = 0
})

describe('a database rule on an action', () => {
  it('is checked against the column the field names', async () => {
    Rule.useDatabaseRunner(async ({ table, column, value }) => {
      asked.push({ table, column, value })
      return value === 'taken@example.com'
    })
    const stacks = createStacksRouter()
    stacks.get('/join', new Action({
      name: 'Join',
      method: 'GET',
      validations: { email: { rule: Rule.unique('users') as any }, name: { rule: schema.string() } },
      handle: () => ({ ok: true }),
    }) as any)
    const join = (email: string) => stacks.bunRouter.handleRequest(new Request(
      `http://localhost/join?name=Ada&email=${encodeURIComponent(email)}`,
      { headers: { accept: 'application/json' } },
    ))

    expect((await join('free@example.com')).status).toBe(200)
    const refused = await join('taken@example.com')
    expect(refused.status).toBe(422)
    expect(await refused.json()).toMatchObject({ errors: { email: expect.any(Array) } })
    expect(new Set(asked.map(query => `${query.table}.${query.column}`))).toEqual(new Set(['users.email']))
  })

  it('takes the last named part of a nested field', () => {
    expect(columnForField('email')).toBe('email')
    expect(columnForField('items.0.sku')).toBe('sku')
    expect(columnForField('items.*.sku')).toBe('sku')
    expect(columnForField('tags.*')).toBe('tags')
  })
})

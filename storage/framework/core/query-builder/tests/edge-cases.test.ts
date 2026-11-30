import { describe, expect, test } from 'bun:test'
import {
  assertSafeIdentifier,
  assertSafeOperator,
  InvalidCursorError,
  isSafeOperator,
  keysetPage,
  validateIdentifier,
} from '../src'

describe('@stacksjs/query-builder adversarial security & keyset edge cases', () => {
  test('validateIdentifier rejects prototype keys, SQL injection, dots, quotes, and oversized names', () => {
    for (const dangerous of [
      '__proto__',
      'constructor',
      'prototype',
      'users.id',
      'id; DROP TABLE users--',
      'id OR 1=1',
      '"id"',
      '`id`',
      '1starts_with_digit',
      '',
      'a'.repeat(65),
      null,
      undefined,
      42,
    ]) {
      const result = validateIdentifier(dangerous)
      expect(result.valid).toBe(false)
      if (!result.valid) {
        expect(['empty', 'too-long', 'invalid-shape', 'not-in-allowlist']).toContain(result.reason)
      }
      expect(() => assertSafeIdentifier(dangerous, { context: 'sort' })).toThrow()
    }

    expect(validateIdentifier('created_at', { allowlist: ['id', 'created_at'] })).toEqual({ valid: true })
    const denied = validateIdentifier('password_hash', { allowlist: ['id', 'created_at'] })
    expect(denied).toEqual({ valid: false, reason: 'not-in-allowlist' })
  })

  test('isSafeOperator and assertSafeOperator accept only allowlisted SQL operators', () => {
    for (const ok of ['=', '!=', '<>', '<', '<=', '>', '>=', 'like', 'LIKE', 'not like', 'ilike', 'in', 'is not', 'between']) {
      expect(isSafeOperator(ok)).toBe(true)
      expect(() => assertSafeOperator(ok)).not.toThrow()
    }

    for (const bad of ['= 1 OR 1=1 --', 'REGEXP', 'MATCH', '==', '&&', 'like ', '', null, 1, {}]) {
      expect(isSafeOperator(bad)).toBe(false)
      expect(() => assertSafeOperator(bad, 'where')).toThrow(/Refusing to use/)
    }
  })

  test('keysetPage rejects tampered cursors, cross-scope replay, oversized cursors, and invalid columns', async () => {
    interface Row extends Record<string, unknown> {
      id: number
      score: number | null
    }

    const makeMockQuery = (rows: Row[]) => {
      const captured: { whereSql?: string, params?: unknown[], limit?: number } = {}
      const q = {
        where(fragment: { sql: string, parameters: unknown[] }) {
          captured.whereSql = fragment.sql
          captured.params = fragment.parameters
          return q
        },
        orderBy() { return q },
        orderByRaw() { return q },
        limit(count: number) {
          captured.limit = count
          return q
        },
        execute: async () => rows,
      }
      return { q, captured }
    }

    const { q: q1 } = makeMockQuery([
      { id: 3, score: 100 },
      { id: 2, score: 90 },
      { id: 1, score: 80 },
    ])
    const page1 = await keysetPage<Row>(q1, {
      order: [{ column: 'score', direction: 'desc' }, { column: 'id', direction: 'desc' }],
      perPage: 2,
      scope: 'tenant:1:leaderboard',
    })
    expect(page1.has_more).toBe(true)
    expect(page1.data).toHaveLength(2)
    expect(typeof page1.next_cursor).toBe('string')

    // Reusing cursor under a different scope must throw InvalidCursorError (422)
    const { q: q2 } = makeMockQuery([])
    await expect(keysetPage<Row>(q2, {
      order: [{ column: 'score', direction: 'desc' }, { column: 'id', direction: 'desc' }],
      perPage: 2,
      scope: 'tenant:2:leaderboard',
      cursor: page1.next_cursor,
    })).rejects.toThrow(InvalidCursorError)

    // Oversized, malformed, non-base64url, or wrong-version cursors fail closed
    for (const badCursor of ['a'.repeat(9000), 'not+base64/url=', 'e30', Buffer.from('[2,"x",[]]').toString('base64url')]) {
      const { q } = makeMockQuery([])
      await expect(keysetPage<Row>(q, {
        order: [{ column: 'id', direction: 'desc' }],
        perPage: 10,
        scope: 's',
        cursor: badCursor,
      })).rejects.toThrow(InvalidCursorError)
    }

    // Invalid perPage / column injection rejected with RangeError / TypeError
    const { q: q3 } = makeMockQuery([])
    await expect(keysetPage<Row>(q3, { order: [{ column: 'id' }], perPage: 0, scope: 's' })).rejects.toThrow(RangeError)
    await expect(keysetPage<Row>(q3, { order: [{ column: 'id' }], perPage: 501, scope: 's' })).rejects.toThrow(RangeError)
    await expect(keysetPage<Row>(q3, { order: [{ column: 'id; DROP TABLE x' }], perPage: 10, scope: 's' })).rejects.toThrow(TypeError)
  })
})

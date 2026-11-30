import { describe, expect, test } from 'bun:test'
import { slugify, uniqueSlug } from '../src'

describe('@stacksjs/slug adversarial edge cases', () => {
  test('uniqueSlug never returns empty string for punctuation-only, whitespace, or emoji-only titles', async () => {
    for (const input of ['', '   ', '!!!???', '🚀🔥🎉', '---___---']) {
      const result = await uniqueSlug(input)
      expect(result.length).toBeGreaterThanOrEqual(8)
      expect(/^[a-z0-9-]+$/.test(result)).toBe(true)
    }
  })

  test('uniqueSlug deduplicates against both DB rows and in-flight claimed sets, and bounds retries at 1000', async () => {
    const taken = new Set<string>(['hello-world', 'hello-world-2'])
    const claimed = new Set<string>(['hello-world-3'])
    const mockConnection = {
      selectFrom: () => ({
        select: () => ({
          where: (_col: string, _op: string, candidate: string) => ({
            executeTakeFirst: async () => (taken.has(candidate) ? { id: 1 } : undefined),
          }),
        }),
      }),
    }

    const first = await uniqueSlug('Hello, World!', {
      table: 'posts',
      column: 'slug',
      connection: mockConnection,
      claimed,
    })
    expect(first).toBe('hello-world-4')
    expect(claimed.has('hello-world-4')).toBe(true)

    const second = await uniqueSlug('Hello, World!', {
      table: 'posts',
      column: 'slug',
      connection: mockConnection,
      claimed,
    })
    expect(second).toBe('hello-world-5')

    // Pathological collision exhaustion (>1000 taken) falls back to cryptographic random suffix
    let queries = 0
    const alwaysTaken = {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () => {
              queries++
              return { id: 1 }
            },
          }),
        }),
      }),
    }
    const fallback = await uniqueSlug('untitled', {
      table: 'posts',
      column: 'slug',
      connection: alwaysTaken,
    })
    expect(queries).toBe(1000)
    expect(fallback).toMatch(/^untitled-[0-9a-z]{8}$/)
  })

  test('slugify handles diacritics, repeated separators, and mixed casing cleanly', () => {
    expect(slugify('  Café   Crème -- 2026!  ')).toBe('cafe-creme-2026')
    expect(slugify('UPPER   CASE   Title')).toBe('upper-case-title')
  })
})

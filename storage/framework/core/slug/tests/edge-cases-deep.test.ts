import { describe, expect, it } from 'bun:test'
import { slugify, uniqueSlug } from '../src/index'

function makeMockConnection(taken: Set<string>) {
  return {
    selectFrom: (_table: string) => ({
      select: (_cols: string[]) => ({
        where: (_col: string, _op: string, val: string) => ({
          executeTakeFirst: async () => (taken.has(val) ? { id: 1 } : undefined),
        }),
      }),
    }),
  }
}

describe('slug — slugify & uniqueSlug deep edge cases', () => {
  it('generates fallback 8-char base36 random slug for empty, punctuation-only, or emoji-only titles', async () => {
    for (const input of ['', '   ', '!!!???', '🎉🔥🚀']) {
      const slug = await uniqueSlug(input)
      expect(slug).toMatch(/^[0-9a-z]{8}$/)
    }
  })

  it('transliterates unicode/diacritics and returns base slug directly when no DB options passed', async () => {
    expect(await uniqueSlug('Café — Crème Brûlée!')).toBe(slugify('Café — Crème Brûlée!'))
    expect(await uniqueSlug('Hello World')).toBe('hello-world')
  })

  it('increments numeric suffix on DB collisions and tracks claimed slugs within a batch', async () => {
    const taken = new Set(['hello-world', 'hello-world-2'])
    const claimed = new Set<string>()
    const connection = makeMockConnection(taken)

    const s1 = await uniqueSlug('Hello World', { table: 'posts' as never, column: 'slug', connection, claimed })
    const s2 = await uniqueSlug('Hello World', { table: 'posts' as never, column: 'slug', connection, claimed })
    const s3 = await uniqueSlug('Hello World', { table: 'posts' as never, column: 'slug', connection, claimed })

    expect(s1).toBe('hello-world-3')
    expect(s2).toBe('hello-world-4')
    expect(s3).toBe('hello-world-5')
    expect(claimed.has('hello-world-3')).toBe(true)
    expect(claimed.has('hello-world-4')).toBe(true)
    expect(claimed.has('hello-world-5')).toBe(true)
  })

  it('falls back to randomized 8-char suffix after exhausting 1000 collision attempts', async () => {
    const alwaysTaken = {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () => ({ id: 1 }),
          }),
        }),
      }),
    }
    const claimed = new Set<string>()
    const slug = await uniqueSlug('Untitled', {
      table: 'posts' as never,
      column: 'slug',
      connection: alwaysTaken,
      claimed,
    })

    expect(slug).toMatch(/^untitled-[0-9a-z]{8}$/)
    expect(claimed.has(slug)).toBe(true)
  })
})

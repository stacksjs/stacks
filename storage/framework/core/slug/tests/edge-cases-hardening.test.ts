import { describe, expect, it } from 'bun:test'
import { slugify, uniqueSlug } from '../src/index'

describe('slug hardening — Unicode, separators, truncation & punctuation edge cases', () => {
  it('handles diacritics, Cyrillic, Greek, Arabic/RTL, CJK, and emoji in slugify', () => {
    expect(slugify('Crème Brûlée')).toBe('creme-brulee')
    expect(slugify('Über Größe', { locale: 'de' })).toBe('ueber-groesse')
    expect(slugify('Привет мир')).toBe('privet-mir')
    expect(slugify('Ελλάδα')).toBe('ellada')
    expect(slugify('مرحبا بالعالم')).toBe('mrhba-balaaalm')
    expect(slugify('🚀 Launch Day 🎉')).toBe('launch-day')
    expect(slugify('cafe\u0301')).toBe('cafe')
  })

  it('handles custom replacements including regex metacharacters and collapses/trims repeated separators', () => {
    expect(slugify('hello   world', { replacement: '_' })).toBe('hello_world')
    expect(slugify('hello   world', { replacement: '.' })).toBe('hello.world')
    expect(slugify('hello   world', { replacement: '+' })).toBe('hello+world')
    expect(slugify('---hello---world---')).toBe('hello-world')
    expect(slugify('...hello...world...', { replacement: '.' })).toBe('hello.world')
    expect(slugify('!!!---???')).toBe('')
  })

  it('handles excludeId = 0 and empty string without skipping the exclusion filter', async () => {
    const capturedWheres: Array<[string, string, unknown]> = []
    const connection = {
      selectFrom: () => ({
        select: () => {
          const builder = {
            where(col: string, op: string, val: unknown) {
              capturedWheres.push([col, op, val])
              return builder
            },
            executeTakeFirst: async () => undefined,
          }
          return builder
        },
      }),
    }

    const slugForZero = await uniqueSlug('My Post', {
      table: 'posts' as never,
      column: 'slug',
      idColumn: 'post_id',
      excludeId: 0,
      connection,
    })
    expect(slugForZero).toBe('my-post')
    expect(capturedWheres).toEqual([
      ['slug', '=', 'my-post'],
      ['post_id', '!=', 0],
    ])

    capturedWheres.length = 0
    await uniqueSlug('My Post', {
      table: 'posts' as never,
      column: 'slug',
      excludeId: '',
      connection,
    })
    expect(capturedWheres).toEqual([
      ['slug', '=', 'my-post'],
      ['id', '!=', ''],
    ])
  })

  it('skips DB queries for slugs already present in claimed set and does not claim on DB failure', async () => {
    let queryCount = 0
    const connection = {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () => {
              queryCount++
              return undefined
            },
          }),
        }),
      }),
    }

    const claimed = new Set<string>(['article', 'article-2'])
    const result = await uniqueSlug('Article', {
      table: 'posts' as never,
      column: 'slug',
      connection,
      claimed,
    })

    expect(result).toBe('article-3')
    // Only 'article-3' should have hit the DB because 'article' and 'article-2' were in claimed
    expect(queryCount).toBe(1)
    expect(claimed.has('article-3')).toBe(true)

    // When DB rejects, the candidate slug must NOT be added to claimed
    const failingConnection = {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () => {
              throw new Error('DB connection lost')
            },
          }),
        }),
      }),
    }

    await expect(uniqueSlug('Fresh Title', {
      table: 'posts' as never,
      column: 'slug',
      connection: failingConnection,
      claimed,
    })).rejects.toThrow('DB connection lost')
    expect(claimed.has('fresh-title')).toBe(false)
  })

  it('produces distinct random 8-char slugs for repeated punctuation-only titles', async () => {
    const generated = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const s = await uniqueSlug('***!!!***')
      expect(s).toMatch(/^[0-9a-z]{8}$/)
      generated.add(s)
    }
    expect(generated.size).toBe(20)
  })
})

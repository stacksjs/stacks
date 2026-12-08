import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flatten } from '../../arrays/src/helpers'
import { DateTime } from '../../datetime/src/now'
import { parse } from '../../datetime/src/parse'
import { loadFile, loadFileSync } from '../../i18n/src/loader'
import { deepMerge } from '../../objects/src/index'
import { deepEqual } from '../../objects/src/transform'
import { uniqueSlug } from '../../slug/src/unique'
import { inlineMarkdown, words, wordWrap } from '../../strings/src/laravel-helpers'
import { merge } from '../../utils/src/merge'
import { Rule } from '../src/db-rules'
import { file } from '../src/file-validator'
import { gatherRequestInput } from '../src/request-validator'

describe('Wave 2 Core Libraries Hardening (#71, #83–#84, #88, #91–#93, #96–#98)', () => {
  it('#71: i18n loadFile/loadFileSync reject symlink escapes and default allowCodeExecution=false with rootDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-w2-i18n-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'stacks-w2-outside-'))
    try {
      const secretFile = join(outsideDir, 'secret.json')
      writeFileSync(secretFile, JSON.stringify({ secret: 'nope' }))
      symlinkSync(secretFile, join(dir, 'link.json'))
      writeFileSync(join(dir, 'evil.js'), 'export default { pwn: true }')

      await expect(loadFile('link.json', { rootDir: dir })).rejects.toThrow(/traversal|symlink/i)
      expect(() => loadFileSync('link.json', { rootDir: dir })).toThrow(/traversal|symlink/i)
      await expect(loadFile('evil.js', { rootDir: dir })).rejects.toThrow(/allowCodeExecution/i)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('#83 & #96: DateTime setters/calendar arithmetic respect non-UTC tz, isSameDay aligns timezones, diffIn* is symmetric, and parse handles bracket literals', () => {
    const ny = new DateTime('2026-06-15T12:00:00.000Z').tz('America/New_York')
    // 2026-06-15 08:00 in America/New_York (EDT = UTC-4)
    expect(ny.hour).toBe(8)
    const set15 = ny.setHour(15)
    expect(set15.hour).toBe(15)
    expect(set15.toISOString()).toBe('2026-06-15T19:00:00.000Z')

    const plusDay = ny.addDays(1)
    expect(plusDay.day).toBe(16)
    expect(plusDay.hour).toBe(8)

    // Cross-timezone isSameDay: 2026-01-02T03:00Z is 2026-01-01 22:00 in America/New_York
    const nyLate = new DateTime('2026-01-01T15:00:00.000Z').tz('America/New_York')
    const utcEarlyNext = new DateTime('2026-01-02T03:00:00.000Z').utc()
    expect(nyLate.isSameDay(utcEarlyNext)).toBe(true)

    // diffIn* sign symmetry for sub-unit negative differences
    const t1 = new DateTime('2026-01-01T00:00:00.000Z').utc()
    const t2 = new DateTime('2026-01-01T00:00:00.500Z').utc()
    expect(t2.diffInSeconds(t1)).toBe(0)
    expect(t1.diffInSeconds(t2)).toBe(0)

    // Bracket-escaped literals in parse()
    const parsed = parse('2026-06-15 at 14:30', 'YYYY-MM-DD [at] HH:mm')
    expect(parsed.getFullYear()).toBe(2026)
    expect(parsed.getMonth()).toBe(5)
    expect(parsed.getDate()).toBe(15)
    expect(parsed.getHours()).toBe(14)
    expect(parsed.getMinutes()).toBe(30)
  })

  it('#84: strings words(), wordWrap(), inlineMarkdown() avoid ReDoS/O(N²) and strip nested HTML tags cleanly', () => {
    const start = performance.now()
    expect(words('one two three four', 2, '...')).toBe('one two...')
    // Adversarial unmatched asterisks that previously backtracked quadratically
    const adversarial = '***a '.repeat(2000)
    const rendered = inlineMarkdown(adversarial)
    expect(rendered.length).toBeGreaterThan(0)
    // Large wordWrap completes quickly in linear time
    const wrapped = wordWrap('word '.repeat(2000).trim(), 40)
    expect(wrapped.length).toBeGreaterThan(0)
    expect(performance.now() - start).toBeLessThan(1000)

    // Deeply nested HTML tags (>16 levels) cannot survive stripHtmlTags
    const nested = `${'<sc<'.repeat(25)}script>${'>'.repeat(25)}`
    const md = inlineMarkdown(nested, { htmlInput: 'strip' })
    expect(md.toLowerCase()).not.toContain('<script')
  })

  it('#88: uniqueSlug validates identifiers and uses a single batched query on real builders', async () => {
    await expect(uniqueSlug('Hello', { table: 'posts; DROP TABLE users' as any, column: 'slug' })).rejects.toThrow(/unsafe SQL identifier/i)
    await expect(uniqueSlug('Hello', { table: 'posts' as any, column: 'slug; --' })).rejects.toThrow(/unsafe SQL identifier/i)

    let executeCalls = 0
    const batchConn = {
      selectFrom: () => {
        const qb: any = {
          select: () => qb,
          where: () => qb,
          execute: async () => {
            executeCalls++
            return [{ slug: 'my-post' }, { slug: 'my-post-2' }, { slug: 'my-post-3' }]
          },
        }
        return qb
      },
    }
    const slug = await uniqueSlug('My Post', { table: 'posts' as any, column: 'slug', connection: batchConn })
    expect(slug).toBe('my-post-4')
    expect(executeCalls).toBe(1)
  })

  it('#91 & #92: db-rules honor isRequired in validateAsync, gatherRequestInput preserves multi-values, and leadingBytes slices before full read', async () => {
    const reqUnique = Rule.unique('users', 'email').required()
    const emptyRes = await reqUnique.validateAsync('')
    expect(emptyRes.valid).toBe(false)

    const reqExists = Rule.exists('teams', 'id').required()
    const emptyExists = await reqExists.validateAsync(null)
    expect(emptyExists.valid).toBe(false)

    // Multi-value query params preserved as arrays
    const req = new Request('https://example.test/items?tag=a&tag=b&single=1')
    const input = await gatherRequestInput(req)
    expect(input.tag).toEqual(['a', 'b'])
    expect(input.single).toBe('1')

    // Custom FileLike class instance with .slice() avoids full .arrayBuffer() read
    let fullReadCalled = false
    let sliceCalled = false
    const fakePngHeader = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52])
    class CustomUpload {
      name = 'photo.png'
      mimetype = 'image/png'
      size = 1024 * 1024
      slice(start = 0, end = 64) {
        sliceCalled = true
        return {
          bytes: async () => fakePngHeader.slice(start, end),
        }
      }
      async arrayBuffer() {
        fullReadCalled = true
        return fakePngHeader.buffer
      }
    }
    const customFile = new CustomUpload()
    const validator = file().mime(['image/png'])
    const mimeRes = await validator.validateAsync!(customFile as any)
    expect(mimeRes.valid).toBe(true)
    expect(sliceCalled).toBe(true)
    expect(fullReadCalled).toBe(false)
  })

  it('#93 & #98: O(N) flatten & Map/Set deepEqual; deepMerge & merge block constructor/prototype and preserve DAG independence', () => {
    const nested = Array.from({ length: 1000 }, (_, i) => [i, [i + 1]])
    expect(flatten(nested)).toHaveLength(2000)

    const m1 = new Map<unknown, unknown>(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i]))
    const m2 = new Map<unknown, unknown>(Array.from({ length: 1000 }, (_, i) => [`k${999 - i}`, 999 - i]))
    expect(deepEqual(m1, m2)).toBe(true)

    const s1 = new Set<unknown>(Array.from({ length: 1000 }, (_, i) => i))
    const s2 = new Set<unknown>(Array.from({ length: 1000 }, (_, i) => 999 - i))
    expect(deepEqual(s1, s2)).toBe(true)

    // Diamond DAG refs must not alias sibling target properties
    const shared = { a: 1 }
    const merged: any = deepMerge({ x: { b: 2 } }, { x: shared, y: shared } as any)
    expect(merged.x).toEqual({ b: 2, a: 1 })
    expect(merged.y).toEqual({ a: 1 })
    expect(merged.y.b).toBeUndefined()

    // Prototype/constructor.prototype pollution blocked
    const pollutedTarget: Record<string, any> = {}
    deepMerge(pollutedTarget, JSON.parse('{"constructor":{"prototype":{"pwn":true}},"prototype":{"pwn":true}}'))
    expect((Object.prototype as any).pwn).toBeUndefined()
    expect(Object.hasOwn(pollutedTarget, 'constructor')).toBe(false)
    expect(Object.hasOwn(pollutedTarget, 'prototype')).toBe(false)

    const mRes = merge({}, JSON.parse('{"constructor":{"prototype":{"pwn":1}},"prototype":{"pwn":2},"ok":3}'))
    expect(Object.hasOwn(mRes, 'constructor')).toBe(false)
    expect(Object.hasOwn(mRes, 'prototype')).toBe(false)
    expect((mRes as any).ok).toBe(3)
  })
})

import { describe, expect, it } from 'bun:test'
import { createAlert, createModal } from '../src/components/modal'
import { renderFontFaceCss, renderFontHead, renderFontPreloads } from '../src/fonts'
import type { FontEntry } from '../src/fonts'
import { buildPageSequence, paginatorVariant, urlForPage } from '../src/pagination'

describe('@stacksjs/ui deep edge cases', () => {
  describe('buildPageSequence numeric and boundary edge cases', () => {
    it('returns empty array for non-finite, zero, negative, or single-page totals', () => {
      expect(buildPageSequence(1, 0)).toEqual([])
      expect(buildPageSequence(1, -5)).toEqual([])
      expect(buildPageSequence(1, 1)).toEqual([])
      expect(buildPageSequence(1, Number.NaN)).toEqual([])
      expect(buildPageSequence(1, Number.POSITIVE_INFINITY)).toEqual([])
      expect(buildPageSequence(1, Number.NEGATIVE_INFINITY)).toEqual([])
      expect(buildPageSequence(1, 1.9)).toEqual([])
    })

    it('clamps out-of-range and non-finite current page safely into [1, last]', () => {
      expect(buildPageSequence(-10, 10, 2)).toEqual([1, 2, 3, '…', 10])
      expect(buildPageSequence(0, 10, 2)).toEqual([1, 2, 3, '…', 10])
      expect(buildPageSequence(100, 10, 2)).toEqual([1, '…', 8, 9, 10])
      expect(buildPageSequence(Number.NaN, 10, 2)).toEqual([1, 2, 3, '…', 10])
      expect(buildPageSequence(Number.POSITIVE_INFINITY, 10, 2)).toEqual([1, 2, 3, '…', 10])
    })

    it('handles negative, non-finite, and fractional window and page numbers without skipping pages or doubling ellipses', () => {
      expect(buildPageSequence(5, 10, -3)).toEqual([1, '…', 5, '…', 10])
      expect(buildPageSequence(2, 10, -5)).toEqual([1, 2, '…', 10])
      expect(buildPageSequence(5, 10, Number.NaN)).toEqual([1, 2, 3, 4, 5, 6, 7, '…', 10])
      expect(buildPageSequence(2.5, 6, 2)).toEqual([1, 2, 3, 4, 5, 6])
      expect(buildPageSequence(3.9, 10.7, 1.8)).toEqual([1, 2, 3, 4, '…', 10])
      expect(buildPageSequence(1, 2, 0)).toEqual([1, 2])
      expect(buildPageSequence(1, 3, 0)).toEqual([1, 2, 3])
      expect(buildPageSequence(1, 4, 0)).toEqual([1, '…', 4])
      expect(buildPageSequence(1, 10, 100)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    })
  })

  describe('urlForPage edge cases', () => {
    it('replaces empty or non-numeric existing page params instead of duplicating them', () => {
      expect(urlForPage({ first_page_url: '/items?page=' }, 3)).toBe('/items?page=3')
      expect(urlForPage({ first_page_url: '/items?q=foo&page=abc#list' }, 4)).toBe('/items?q=foo&page=4#list')
      expect(urlForPage({ next_page_url: '/items?page=-1&sort=desc' }, 2)).toBe('/items?page=2&sort=desc')
    })

    it('handles trailing ? and & cleanly without producing ?& or &&', () => {
      expect(urlForPage({ first_page_url: '/items?' }, 2)).toBe('/items?page=2')
      expect(urlForPage({ first_page_url: '/items?a=1&' }, 2)).toBe('/items?a=1&page=2')
      expect(urlForPage({ first_page_url: '/items?#top' }, 2)).toBe('/items?page=2#top')
    })

    it('does not confuse parameters ending with page (e.g. per_page) with page', () => {
      expect(urlForPage({ first_page_url: '/items?per_page=25' }, 3)).toBe('/items?per_page=25&page=3')
    })
  })

  describe('paginatorVariant edge cases', () => {
    it('rejects primitives, arrays with extra keys, and empty objects', () => {
      expect(paginatorVariant(0)).toBe('unknown')
      expect(paginatorVariant(false)).toBe('unknown')
      expect(paginatorVariant({})).toBe('unknown')
      const arr = Object.assign([], { total: 10, last_page: 2 })
      expect(paginatorVariant(arr)).toBe('unknown')
    })

    it('respects cursor > full > simple precedence even when values are null/0', () => {
      expect(paginatorVariant({ next_cursor: null })).toBe('cursor')
      expect(paginatorVariant({ total: 0, last_page: 0 })).toBe('full')
      expect(paginatorVariant({ current_page: 1, per_page: 15 })).toBe('simple')
    })
  })

  describe('fonts sanitization, prototype safety, and layout formatting', () => {
    it('guards against prototype-chain format keys (toString, constructor, __proto__)', () => {
      for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
        const entry = { family: 'Inter', src: '/fonts/inter.woff2', format: protoKey as FontEntry['format'] }
        const preload = renderFontPreloads([entry])
        const css = renderFontFaceCss([entry])
        expect(preload).toContain('type="font/woff2"')
        expect(preload).not.toContain('native code')
        expect(css).toContain(`format('woff2')`)
        expect(css).not.toContain('native code')
      }
    })

    it('blocks control-char obfuscated and nested </style breakout sequences', () => {
      const head = renderFontHead([
        {
          family: 'Inter</st\x00yle></st</styleyle>',
          src: '/fonts/inter.woff2</sty\x00le></st</styleyle><script>alert(1)</script>',
          weight: '400</st\x00yle>',
          style: 'normal</st</styleyle>' as FontEntry['style'],
          display: '$$$' as FontEntry['display'],
          unicodeRange: 'U+0000-00FF</st\x00yle>',
        },
      ])

      expect(head.match(/<\/style>/gi)?.length).toBe(1)
      expect(head).not.toContain('<script>')
      expect(head).toContain('font-display: swap;')
    })

    it('does not emit a leading blank line in renderFontHead when all fonts have preload: false', () => {
      const head = renderFontHead([
        { family: 'Inter', src: '/fonts/inter.woff2', preload: false },
      ])
      expect(head.startsWith('<style>\n')).toBe(true)
      expect(head).not.toContain('<link rel="preload"')
    })

    it('escapes HTML attribute metacharacters in preload href', () => {
      const preload = renderFontPreloads([
        { family: 'Inter', src: '/fonts/a"b\'c<d>e&f.woff2' },
      ])
      expect(preload).toContain('href="/fonts/a&quot;b&#39;c&lt;d&gt;e&amp;f.woff2"')
    })
  })

  describe('createModal and createAlert subscriber edge cases', () => {
    it('does not double-notify a listener added during publish and respects mid-publish unsubscribes', () => {
      const modal = createModal<string>('init')
      const bCalls: Array<{ open: boolean, value?: string }> = []
      const cCalls: Array<{ open: boolean, value?: string }> = []
      let unsubC: (() => void) | undefined

      let addedB = false
      modal.subscribe((snap) => {
        if (snap.open && !addedB) {
          addedB = true
          modal.subscribe(s => bCalls.push(s))
          unsubC?.()
        }
      })
      unsubC = modal.subscribe(s => cCalls.push(s))

      // C received initial snapshot on subscribe
      expect(cCalls).toHaveLength(1)

      modal.open('first')
      // B was subscribed during publish: should only have received the immediate subscribe notification ONCE
      expect(bCalls).toEqual([{ open: true, value: 'first' }])
      // C was unsubscribed before being visited in the same publish
      expect(cCalls).toHaveLength(1)

      modal.close()
      expect(bCalls).toEqual([
        { open: true, value: 'first' },
        { open: false, value: 'first' },
      ])
      expect(cCalls).toHaveLength(1)
    })

    it('preserves value on close and allows toggling with explicit override values', () => {
      const alert = createAlert({ title: 'Initial', tone: 'info' })
      expect(alert.snapshot).toEqual({ open: false, value: { title: 'Initial', tone: 'info' } })

      alert.toggle({ title: 'Updated', tone: 'danger' })
      expect(alert.snapshot).toEqual({ open: true, value: { title: 'Updated', tone: 'danger' } })

      alert.toggle()
      expect(alert.snapshot).toEqual({ open: false, value: { title: 'Updated', tone: 'danger' } })
    })
  })
})

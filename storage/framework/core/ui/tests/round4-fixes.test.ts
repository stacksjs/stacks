import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as autocomplete from '../src/components/autocomplete'
import { renderFontFaceCss, renderFontHead } from '../src/fonts'
import { urlForPage } from '../src/pagination'

describe('@stacksjs/ui round 4 fixes', () => {
  describe('fonts CSS injection defense', () => {
    it('strips </style breakouts and control characters from unicodeRange and font metadata', () => {
      const head = renderFontHead([
        {
          family: 'Inter</STYLE>\x00',
          src: '/fonts/inter.woff2</style>\r\n',
          weight: '400; }</style><script>alert(1)</script>' as any,
          style: 'normal\x07</StYlE><img src=x>' as any,
          display: 'swap; }</style><svg>' as any,
          unicodeRange: 'U+0000-00FF; }</style><script>alert(1)</script>\r\n\x00',
        },
      ])

      // Only the single legitimate closing </style> emitted by renderFontHead may appear
      expect(head.match(/<\/style>/gi)?.length).toBe(1)
      expect(head).not.toContain('<script>')
      expect(head).not.toContain('<img')
      expect(head).not.toContain('<svg')
      expect(head).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)

      const css = renderFontFaceCss([
        {
          family: 'Inter',
          src: '/fonts/inter.woff2',
          unicodeRange: 'U+0000-00FF, U+0131, U+20??',
        },
      ])
      expect(css).toContain('unicode-range: U+0000-00FF, U+0131, U+20??;')
    })
  })

  describe('urlForPage #hash handling', () => {
    it('inserts or updates ?page=N before any #hash fragment', () => {
      expect(urlForPage({ first_page_url: '/users#results' }, 3))
        .toBe('/users?page=3#results')
      expect(urlForPage({ first_page_url: '/users?q=ada#results' }, 3))
        .toBe('/users?q=ada&page=3#results')
      expect(urlForPage({ next_page_url: '/users?page=2&q=ada#results' }, 5))
        .toBe('/users?page=5&q=ada#results')
      expect(urlForPage({ first_page_url: '/users#section?page=2' }, 4))
        .toBe('/users?page=4#section?page=2')
      expect(urlForPage({ next_page_url: 'https://example.test/posts?sort=asc&page=1#top' }, 9))
        .toBe('https://example.test/posts?sort=asc&page=9#top')
    })
  })

  describe('autocomplete.ts isolatedModules validity', () => {
    it('is a non-empty ES module file', () => {
      const source = readFileSync(join(import.meta.dir, '../src/components/autocomplete.ts'), 'utf8')
      expect(source.trim().length).toBeGreaterThan(0)
      expect(source).toContain('export')
      expect(typeof autocomplete).toBe('object')
    })
  })
})

import { describe, expect, test } from 'bun:test'
import {
  normalizePath,
  renderSafeMarkdown,
  safeUrl,
  sanitizeRichText,
} from '../src'

describe('@stacksjs/cms XSS, URL, and path edge cases', () => {
  test('safeUrl blocks javascript:, vbscript:, data:, control chars, whitespace, and backslashes', () => {
    expect(safeUrl('https://stacksjs.com/docs')).toBe('https://stacksjs.com/docs')
    expect(safeUrl('/relative/path')).toBe('/relative/path')
    expect(safeUrl('#section-1')).toBe('#section-1')
    expect(safeUrl('mailto:hi@stacksjs.com', 'link')).toBe('mailto:hi@stacksjs.com')
    expect(safeUrl('mailto:hi@stacksjs.com', 'image')).toBeNull()

    for (const dangerous of [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://example.com\\evil',
      'https://example.com/\u0000x',
      'java\tscript:alert(1)',
    ]) {
      expect(safeUrl(dangerous)).toBeNull()
    }
  })

  test('sanitizeRichText strips dangerous elements, event handlers, entity-obfuscated URLs, and enforces noopener noreferrer on _blank', () => {
    const dirty = [
      '<script>alert(1)</script>',
      '<svg onload="alert(1)"><script>x()</script></svg>',
      '<img src="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)" onerror="alert(2)">',
      '<a href="https://example.com" target="_blank" rel="opener external" onclick="steal()">Link</a>',
      '<p style="background:url(javascript:alert(1))">Safe text</p>',
    ].join('')

    const clean = sanitizeRichText(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('<svg')
    expect(clean).not.toContain('onerror')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('javascript:')
    expect(clean).not.toContain('style=')
    expect(clean).toContain('Safe text')
    // rel="opener external" must strip opener and enforce noopener + noreferrer
    expect(clean).not.toMatch(/\bopener\b/)
    expect(clean).toContain('noopener')
    expect(clean).toContain('noreferrer')

    // Nested reconstruction attack stabilizes cleanly
    const nested = '<scr<script>ipt>alert(1)</scr</script>ipt>'
    expect(sanitizeRichText(nested)).not.toContain('<script')
  })

  test('renderSafeMarkdown escapes raw HTML and strips dangerous markdown link schemes', () => {
    const md = '# Title\n\n<script>alert(1)</script>\n\n[click](javascript:alert(1)) and [ok](https://stacksjs.com)'
    const html = renderSafeMarkdown(md)
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('javascript:alert(1)')
    expect(html).toContain('https://stacksjs.com')
  })

  test('normalizePath collapses slashes, trailing slashes, and empty input consistently', () => {
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('/')).toBe('/')
    expect(normalizePath('blog/post/')).toBe('/blog/post')
    expect(normalizePath('///docs//intro///')).toBe('/docs/intro')
  })
})

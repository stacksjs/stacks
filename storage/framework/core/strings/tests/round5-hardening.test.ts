import { describe, expect, it } from 'bun:test'
import { inlineMarkdown, markdown } from '../src/laravel-helpers'
import { isBase32, isCurrency, isEmail, isFQDN, isHSL, isIP, isISBN } from '../src/validators'

describe('@stacksjs/strings Round 5 markdown hardening', () => {
  it('handles fenced code blocks with special info strings without hanging or OOM', () => {
    const cpp = markdown('```c++\nint main() { return 0; }\n```')
    expect(cpp).toContain('<pre><code class="language-c++">')
    expect(cpp).toContain('int main()')

    const titled = markdown('```ts title="example.ts"\nconst x = 1\n```')
    expect(titled).toContain('<pre><code class="language-ts">')

    const dotenv = markdown('```.env\nAPP_KEY=secret\n```')
    expect(dotenv).toContain('<pre><code class="language-env">')

    const xssLang = markdown('```"><script>alert(1)</script>\ncode\n```')
    expect(xssLang).not.toContain('<script>')
  })

  it('rejects data:image/svg+xml while permitting safe raster data URIs', () => {
    const svgImg = inlineMarkdown('![x](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)')
    expect(svgImg).toContain('src=""')
    expect(svgImg).not.toContain('svg+xml')

    const svgRaw = inlineMarkdown('![x](data:image/svg+xml,%3Csvg%20onload=alert(1)%3E)')
    expect(svgRaw).toContain('src=""')
    expect(svgRaw).not.toContain('svg+xml')

    const svgLink = inlineMarkdown('[click](data:image/svg+xml;base64,PHN2Zz4=)')
    expect(svgLink).toContain('href=""')

    const pngImg = inlineMarkdown('![ok](data:image/png;base64,iVBORw0KGgo=)')
    expect(pngImg).toContain('src="data:image/png;base64,iVBORw0KGgo="')
  })

  it('rejects protocol-relative and backslash-prefixed URLs while keeping relative paths', () => {
    for (const bad of ['//evil.example/phish', '///evil.example/phish', '/\\evil.example/phish', '\\\\evil.example/phish']) {
      expect(inlineMarkdown(`[click](${bad})`)).toContain('href=""')
      expect(inlineMarkdown(`![img](${bad})`)).toContain('src=""')
    }
    for (const spaced of [' //evil.example/phish', '/\t/evil.example/phish']) {
      expect(inlineMarkdown(`[click](${spaced})`)).not.toMatch(/href="[^"]*evil\.example/)
      expect(inlineMarkdown(`![img](${spaced})`)).not.toMatch(/src="[^"]*evil\.example/)
    }
    expect(inlineMarkdown('[docs](/docs)')).toContain('href="/docs"')
    expect(inlineMarkdown('[sec](#section)')).toContain('href="#section"')
    expect(inlineMarkdown('[site](https://example.com)')).toContain('href="https://example.com"')
  })

  it('loop-strips nested tags, unclosed tags, and HTML comments in strip mode', () => {
    const nested = inlineMarkdown('<scr<script>ipt>alert(1)</scr</script>ipt>', { htmlInput: 'strip' })
    expect(nested).not.toContain('<script>')
    expect(nested).not.toContain('<scr')

    const unclosed = inlineMarkdown('Hello <img src=x onerror=alert(1)', { htmlInput: 'strip' })
    expect(unclosed).toBe('Hello ')

    const comment = inlineMarkdown('Before <!-- hidden <script> --> After', { htmlInput: 'strip' })
    expect(comment).toBe('Before  After')
  })

  it('parses adversarial link/image inputs in linear time (no ReDoS)', () => {
    const evil = `[label](${'a('.repeat(5000)}!`
    const start = performance.now()
    const rendered = inlineMarkdown(evil)
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(200)
    expect(rendered).toContain('[label]')
  })

  it('avoids placeholder collisions and resolves linked images [![badge](img.svg)](url)', () => {
    const badge = inlineMarkdown('[![build](https://img.shields.io/badge.svg)](https://ci.example.com)')
    expect(badge).toBe('<a href="https://ci.example.com"><img src="https://img.shields.io/badge.svg" alt="build" /></a>')

    const spoofed = inlineMarkdown('Literal \u0000LINK0\u0000 and [real](https://example.com)')
    expect(spoofed).toContain('\u0000LINK0\u0000')
    expect(spoofed).toContain('<a href="https://example.com">real</a>')
  })
})

describe('@stacksjs/strings Round 5 validator hardening', () => {
  it('isIP rejects leading-zero IPv4 octets (octal SSRF bypass)', () => {
    expect(isIP('0177.0.0.1')).toBe(false)
    expect(isIP('127.00.0.1')).toBe(false)
    expect(isIP('010.0.0.1')).toBe(false)
    expect(isIP('::ffff:0177.0.0.1')).toBe(false)
    expect(isIP('127.0.0.1')).toBe(true)
    expect(isIP('0.0.0.0')).toBe(true)
    expect(isIP('::ffff:127.0.0.1')).toBe(true)
  })

  it('isEmail validates domain labels and local part strictly', () => {
    expect(isEmail('a@-.com')).toBe(false)
    expect(isEmail('a@foo!bar.com')).toBe(false)
    expect(isEmail('a..b@example.com')).toBe(false)
    expect(isEmail('.a@example.com')).toBe(false)
    expect(isEmail('a.@example.com')).toBe(false)
    expect(isEmail('user@sub.xn--p1ai')).toBe(true)
    expect(isEmail('alice.smith+dev@example.com')).toBe(true)
  })

  it('isFQDN accepts punycode TLDs', () => {
    expect(isFQDN('example.xn--p1ai')).toBe(true)
    expect(isFQDN('sub.example.xn--80akhbyknj4f')).toBe(true)
    expect(isFQDN('example.xn--bad-')).toBe(false)
  })

  it('isHSL enforces hue 0-360 and saturation/lightness 0-100%', () => {
    expect(isHSL('hsl(360, 100%, 100%)')).toBe(true)
    expect(isHSL('hsl(0, 0%, 0%)')).toBe(true)
    expect(isHSL('hsl(361, 50%, 50%)')).toBe(false)
    expect(isHSL('hsl(120, 101%, 50%)')).toBe(false)
    expect(isHSL('hsl(120, 50%, 105%)')).toBe(false)
  })

  it('isBase32 enforces RFC 4648 length and padding rules', () => {
    expect(isBase32('MZXW6===')).toBe(true)
    expect(isBase32('MZXW6YTBOI======')).toBe(true)
    expect(isBase32('JBSWY3DPEBLW64TMMQ======')).toBe(true)
    expect(isBase32('MZXW6YTBOI')).toBe(false) // not multiple of 8
    expect(isBase32('MZXW6==')).toBe(false) // invalid padding count
    expect(isBase32('MZ======')).toBe(true)
    expect(isBase32('M=======')).toBe(false) // 7 '=' invalid
  })

  it('isCurrency rejects malformed grouping and supports negative amounts', () => {
    expect(isCurrency('1,000000')).toBe(false)
    expect(isCurrency('1,00')).toBe(false)
    expect(isCurrency('-$1,000.00')).toBe(true)
    expect(isCurrency('$-1,000.00')).toBe(true)
    expect(isCurrency('-500.50')).toBe(true)
    expect(isCurrency('$1000000.00')).toBe(true)
  })

  it('isISBN accepts lowercase x check digit in ISBN-10', () => {
    expect(isISBN('0-8044-2957-x')).toBe(true)
    expect(isISBN('0-8044-2957-X')).toBe(true)
    expect(isISBN('0-8044-2957-9')).toBe(false)
  })
})

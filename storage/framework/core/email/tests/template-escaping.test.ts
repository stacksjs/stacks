import { describe, expect, it } from 'bun:test'
import { renderHtml, safe, SafeHtml } from '../src/template'

// Regression coverage for stacksjs/stacks#1871 M-1.
//
// `renderHtml(template, variables)` is the same code path the file-loading
// `template(name, opts)` runs through after reading the .html template
// off disk. Exercising it directly here avoids fixture files.

describe('template variable HTML escaping (stacksjs/stacks#1871 M-1)', () => {
  it('escapes <, >, & in user-supplied string values', () => {
    const { html } = renderHtml('<p>Hello, {{ name }}!</p>', {
      name: '<img src=x onerror=alert(1)>',
    })
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
    expect(html).toContain('&gt;')
  })

  it('escapes double quotes and apostrophes (attribute-context safety)', () => {
    const { html } = renderHtml('<a href="{{ url }}">click</a>', {
      url: 'javascript:alert("x")',
    })
    expect(html).toContain('&quot;')
    // The escaped value still appears, just without breaking out of the attribute.
    expect(html).toContain('javascript:alert(&quot;x&quot;)')
  })

  it('escapes ampersands so query strings render correctly in attributes', () => {
    const { html } = renderHtml('<a href="{{ url }}">link</a>', {
      url: 'https://example.test/?a=1&b=2',
    })
    expect(html).toContain('a=1&amp;b=2')
  })

  it('null and undefined become empty strings (no `null` literal)', () => {
    const { html } = renderHtml('<p>{{ a }}-{{ b }}</p>', {
      a: null,
      b: undefined,
    })
    expect(html).toContain('<p>-</p>')
  })

  it('numbers and booleans coerce safely', () => {
    const { html } = renderHtml('<p>{{ n }}/{{ b }}</p>', {
      n: 42,
      b: true,
    })
    expect(html).toContain('<p>42/true</p>')
  })

  it('safe() opts a value out of escaping (for pre-rendered HTML)', () => {
    const { html } = renderHtml('<div>{{ block }}</div>', {
      block: safe('<strong>bold</strong>'),
    })
    expect(html).toContain('<strong>bold</strong>')
    // No double-escape happens
    expect(html).not.toContain('&lt;strong')
  })

  it('safe() values bypass escaping but adjacent unsafe values still escape', () => {
    const { html } = renderHtml('<p>{{ greeting }}: {{ payload }}</p>', {
      greeting: '<b>Hi</b>',
      payload: safe('<em>html</em>'),
    })
    expect(html).toContain('&lt;b&gt;Hi&lt;/b&gt;')
    expect(html).toContain('<em>html</em>')
  })

  it('SafeHtml instance is recognized identically to safe() factory', () => {
    const { html } = renderHtml('<div>{{ x }}</div>', {
      x: new SafeHtml('<i>i</i>'),
    })
    expect(html).toContain('<i>i</i>')
  })

  it('performs single-pass replacement so variable values cannot trigger nested token substitution', () => {
    const { html } = renderHtml('<p>{{ outer }}</p>', {
      outer: '{{ injection }}',
      injection: 'should-not-appear',
    })
    expect(html).not.toContain('should-not-appear')
    expect(html).toContain('{{ injection }}')
  })

  it('preserves literal dollar replacement patterns like $$ and $& in variable values', () => {
    const { html } = renderHtml('<p>{{ price }}</p>', {
      price: '$$100 and $&',
    })
    expect(html).toBe('<p>$$100 and $&amp;</p>')
  })
})

describe('list and record variables', () => {
  // They are for `.stx` templates, which receive them as props and loop over
  // them. An `.html` template can only substitute, so it prints nothing for
  // one rather than `[object Object]`.
  it('renders a list or record as empty in an .html template', () => {
    const { html } = renderHtml('<p>[{{ rows }}][{{ row }}]</p>', {
      rows: [{ label: '/pricing', views: '12' }],
      row: { label: '/pricing' },
    })
    expect(html).toContain('<p>[][]</p>')
    expect(html).not.toContain('[object Object]')
  })
})

import { describe, expect, it } from 'bun:test'
import { Window } from 'very-happy-dom'
import type { BrowserDriver } from '../src/browser'
import { Browser } from '../src/browser'
import {
  auditDomAccessibilityScript,
  auditHtmlAccessibility,
  formatA11yViolations,
} from '../src'

function createEvalDriver(html: string): BrowserDriver {
  const noop = async () => {}
  return {
    navigate: noop,
    async evaluate<T = string>(expression: string): Promise<T> {
      const win = new Window()
      try {
        win.document.write(html)
        // Execute the exact browser audit script against the virtual DOM document
        // eslint-disable-next-line no-new-func
        const runner = new Function('document', `return ${expression}`)
        return runner(win.document) as T
      }
      finally {
        if (typeof (win as { close?: () => void }).close === 'function') {
          ;(win as { close: () => void }).close()
        }
      }
    },
    click: noop,
    press: noop,
    clickLink: noop,
    type: noop,
    clear: noop,
    select: noop,
    check: noop,
    attach: noop,
    keys: noop,
    screenshot: noop,
    getUrl: async () => 'http://localhost:3000/',
    getTitle: async () => 'Test',
    getBodyText: async () => '',
    getElementText: async () => null,
    isVisible: async () => false,
    exists: async () => false,
    getInputValue: async () => null,
    isChecked: async () => null,
  }
}

describe('accessibility auditing (a11y)', () => {
  it('passes a clean, accessible HTML5 document with zero violations', () => {
    const goodHtml = `<!doctype html>
      <html lang="en">
        <head><title>Accessible Dashboard</title></head>
        <body>
          <main>
            <h1>Dashboard</h1>
            <h2>Profile</h2>
            <img src="/avatar.png" alt="User avatar" />
            <img src="/divider.png" role="presentation" />
            <img src="/icon.png" aria-hidden="true" />
            <form>
              <label for="email">Email</label>
              <input id="email" type="email" />
              <label>Bio <textarea name="bio"></textarea></label>
              <select aria-label="Role"><option>Admin</option></select>
              <span id="notes-label">Notes</span>
              <input type="text" aria-labelledby="notes-label" />
              <input type="hidden" name="_token" value="abc" />
              <input type="submit" value="Save" />
              <button type="submit">Save Changes</button>
              <button type="button" aria-label="Close"><svg aria-hidden="true"></svg></button>
              <a href="/help"><img src="/help.png" alt="Help Center" /></a>
            </form>
          </main>
        </body>
      </html>`

    const result = auditHtmlAccessibility(goodHtml)
    expect(result.passed).toBe(true)
    expect(result.violations).toEqual([])
    expect(result.checkedRules).toHaveLength(9)
  })

  it('catches every high-signal WCAG 2.1 rule violation', () => {
    const badHtml = `<!doctype html>
      <html>
        <head><title>   </title></head>
        <body>
          <h1>Title</h1>
          <h3>Skipped h2</h3>
          <img src="/hero.jpg" />
          <input type="text" id="dup" />
          <select id="dup"><option>One</option></select>
          <button></button>
          <a href="/empty"><span>   </span></a>
        </body>
      </html>`

    const result = auditHtmlAccessibility(badHtml)
    expect(result.passed).toBe(false)

    const rules = new Set(result.violations.map(v => v.rule))
    expect(rules.has('img-alt')).toBe(true)
    expect(rules.has('label')).toBe(true)
    expect(rules.has('html-has-lang')).toBe(true)
    expect(rules.has('document-title')).toBe(true)
    expect(rules.has('landmark-main')).toBe(true)
    expect(rules.has('heading-order')).toBe(true)
    expect(rules.has('duplicate-id')).toBe(true)
    expect(rules.has('button-name')).toBe(true)
    expect(rules.has('link-name')).toBe(true)

    const formatted = formatA11yViolations(result.violations)
    expect(formatted).toContain('[img-alt]')
    expect(formatted).toContain('[heading-order]')
  })

  it('respects ignoreRules and level: A filtering', () => {
    const html = `<!doctype html>
      <html lang="en">
        <head><title>Levels</title></head>
        <body>
          <h1>Top</h1>
          <h3>Skipped</h3>
          <img src="/x.png" />
        </body>
      </html>`

    // Level A skips AA rules (`landmark-main`, `heading-order`)
    const levelA = auditHtmlAccessibility(html, { level: 'A' })
    expect(levelA.violations.map(v => v.rule)).toEqual(['img-alt'])

    // Ignoring `img-alt` at level A passes cleanly
    const ignored = auditHtmlAccessibility(html, { level: 'A', ignoreRules: ['img-alt'] })
    expect(ignored.passed).toBe(true)
  })

  /*
   * What is not rendered is not in the accessibility tree. A framework's loop
   * template or false branch sits in server HTML behind a cloak attribute its
   * own stylesheet hides until hydration; it is not an unnamed button.
   */
  it('skips elements the page does not render', () => {
    const page = (head: string, body: string): string => `<!doctype html>
      <html lang="en"><head><title>Hidden</title>${head}</head>
      <body><main><h1>Top</h1>${body}</main></body></html>`

    const unrendered = page('<style>[x-cloak]{display:none !important}</style>', `
      <button x-cloak :text="label()"></button>
      <div x-cloak><input :aria-label="name()"></div>
      <button hidden></button>
      <div inert><button></button></div>
      <button style="display: none"></button>
      <div style="color:red; visibility:hidden"><a href="/x"></a></div>`)
    expect(auditHtmlAccessibility(unrendered).violations).toEqual([])

    // Without a rule hiding it, a cloak attribute hides nothing.
    const uncloaked = auditHtmlAccessibility(page('', '<button x-cloak></button>'))
    expect(uncloaked.violations.map(v => v.rule)).toEqual(['button-name'])

    // A rule that hides on a more specific selector is not read as hiding the attribute.
    const scoped = auditHtmlAccessibility(page('<style>.menu [data-open]{display:none}</style>', '<button data-open></button>'))
    expect(scoped.violations.map(v => v.rule)).toEqual(['button-name'])
  })

  it('runs in-browser via Browser.auditAccessibility() and Browser.assertAccessible()', async () => {
    const script = auditDomAccessibilityScript()
    expect(typeof script).toBe('string')
    expect(script).toContain('img-alt')

    const cleanBrowser = new Browser(createEvalDriver(`<!doctype html>
      <html lang="en"><head><title>Clean</title></head><body><main><h1>Ok</h1></main></body></html>`))
    const cleanResult = await cleanBrowser.auditAccessibility()
    expect(cleanResult.passed).toBe(true)
    expect(await cleanBrowser.assertAccessible()).toBe(cleanBrowser)

    const brokenBrowser = new Browser(createEvalDriver(`<!doctype html>
      <html lang="en"><head><title>Broken</title></head><body><main><img src="/missing-alt.png" /><button></button></main></body></html>`))
    const brokenResult = await brokenBrowser.auditAccessibility()
    expect(brokenResult.passed).toBe(false)
    expect(brokenResult.violations.map(v => v.rule)).toEqual(['img-alt', 'button-name'])

    await expect(brokenBrowser.assertAccessible()).rejects.toThrow(/\[img-alt\][\s\S]*\[button-name\]/)
    // Ignoring those rules allows assertAccessible to succeed
    await brokenBrowser.assertAccessible({ ignoreRules: ['img-alt', 'button-name'] })
  })
})

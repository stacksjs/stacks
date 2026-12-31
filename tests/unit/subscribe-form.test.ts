/**
 * The newsletter signup is a framework feature: one component, one endpoint.
 *
 * `<SubscribeForm>` ships in the framework defaults and every signup on
 * stacksjs.com (and the framework's own ComingSoon page) uses it, so a fix to
 * the form or its messages lands everywhere at once. These pin that, and the
 * component's own contract: stx bindings, a plain-form fallback, and an
 * answer for every outcome the endpoint can give.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { renderTemplate } from '@stacksjs/stx'
import { subscribeOutcomeFrom } from '../../resources/data/blog'

const root = join(import.meta.dir, '../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const component = read('storage/framework/defaults/resources/components/Marketing/SubscribeForm.stx')

describe('SubscribeForm', () => {
  test('is bound with stx, not by querying the document', () => {
    expect(component).toContain('@submit.prevent="submit()"')
    expect(component).toContain('x-model.trim="email"')
    expect(component).not.toMatch(/document\.|window\.|querySelector/)
  })

  test('still posts as a plain form without JavaScript', () => {
    expect(component).toContain('action="/api/email/subscribe"')
    expect(component).toContain('method="POST"')
    for (const field of ['source', 'list', 'return'])
      expect(component).toContain(`name="${field}"`)
  })

  test('renders what it shows before its script has run', () => {
    // As an island the form paints before hydration. Every string and class a
    // reader sees, and every value a plain post sends, has to be in the
    // server-rendered markup, with the binding taking over afterwards.
    expect(component).toMatch(/<script server>[\s\S]*defineProps\(\)[\s\S]*<\/script>/)
    expect(component).toContain('<span :text="label()">{{ initial.label }}</span>')
    const markup = component.replace(/\s*\n\s*>/g, '>').replace(/\s*\n\s*/g, ' ')

    expect(markup).toContain(':text="intro() || \'Email address\'">{{ initial.intro || \'Email address\' }}</label>')
    expect(component).toContain('placeholder="{{ initial.placeholder }}"')
    expect(component).toContain('class="subscribe-form__button {{ initial.buttonClass }}"')
    for (const [field, value] of [['source', 'source'], ['list', 'list'], ['return', 'returnTo']])
      expect(markup).toContain(`name="${field}" value="{{ initial.${value} }}"`)
  })

  // A <form> with no name is not a landmark and is announced as nothing: a
  // reader tabbing into the field hears "edit text" with no word on what the
  // form around it is for. Rendered, because the name has to be in the markup
  // the server sends, before any script has run.
  test('is a form with an accessible name: its own button label', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'subscribe-form-'))
    try {
      const view = join(dir, 'page.stx')
      writeFileSync(view, '<main>\n<SubscribeForm />\n<SubscribeForm label="Get the launch email" intro="Release notes, once a month" />\n<SubscribeForm label=\'Say "hi" & more\' />\n</main>\n')
      const html = String(await renderTemplate(view, { options: { componentsDir: join(root, 'storage/framework/defaults/resources/components/Marketing') } }))
      const forms = html.match(/<form[^>]*>/g) ?? []
      expect(forms).toHaveLength(3)
      const names = forms.map(form => / aria-label="([^"]*)"/.exec(form)?.[1])
      // The default, the page's own label, and one that needed escaping.
      expect(names).toEqual(['Subscribe', 'Get the launch email', 'Say &quot;hi&quot; &amp; more'])
      // The name follows the label once the script runs, as the button text does.
      for (const form of forms)
        expect(form).toContain(':aria-label="label()"')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('has something to say for every outcome the endpoint gives', () => {
    const action = read('storage/framework/defaults/app/Actions/SubscriberEmailAction.ts')
    const outcomes = action.match(/type Outcome = ([^\n]+)/)?.[1]?.match(/'([a-z]+)'/g)?.map(s => s.slice(1, -1)) ?? []
    expect(outcomes.sort()).toEqual(['already', 'busy', 'error', 'invalid', 'pending', 'subscribed'])
    for (const outcome of outcomes)
      expect(component).toContain(`'${outcome}'`)
  })

  test('styles itself at zero specificity so an app can restyle it', () => {
    const style = component.slice(component.indexOf('<style>'))
    const selectors = style.match(/^\s{2}[^\s@}][^{]*\{/gm) ?? []
    expect(selectors.length).toBeGreaterThan(5)
    for (const selector of selectors)
      expect(selector.trim().startsWith(':where(')).toBe(true)
  })
})

describe('every signup uses it', () => {
  for (const file of [
    'resources/partials/blog-subscribe.stx',
    'resources/views/index.stx',
    'resources/views/coming-soon.stx',
    'storage/framework/defaults/resources/components/Marketing/ComingSoon.stx',
  ]) {
    test(file, () => {
      const source = read(file)
      expect(source).toContain('<SubscribeForm')
      // No page talks to the endpoint by hand any more.
      expect(source.replace(/\{\{--[\s\S]*?--\}\}/g, '')).not.toMatch(/fetch\(['"]\/api\/email\/subscribe/)
    })
  }
})

describe('the ?subscribe= a page comes back with', () => {
  test('names an outcome or nothing', () => {
    expect(subscribeOutcomeFrom({ subscribe: 'busy' })).toBe('busy')
    expect(subscribeOutcomeFrom({ subscribe: 'toString' })).toBe('')
    expect(subscribeOutcomeFrom({})).toBe('')
    expect(subscribeOutcomeFrom(undefined)).toBe('')
  })
})

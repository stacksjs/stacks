import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createCustomerTyping } from '../src/functions/customer-typing'
import { createSupport } from '../src/functions/loader'
import { messengerDirection, messengerLocale } from '../src/functions/messenger-locale'

describe('@stacksjs/support-elements Round 5 hardening', () => {
  it('exports cleanly typed controllers and locale helpers', () => {
    const typing = createCustomerTyping(async () => ({}))
    expect(typeof typing.input).toBe('function')
    expect(typeof typing.listen).toBe('function')
    expect(typeof typing.stop).toBe('function')

    const controller = createSupport()
    expect(typeof controller.boot).toBe('function')
    expect(typeof controller.open).toBe('function')
    expect(typeof controller.close).toBe('function')

    expect(messengerLocale('en')).toBe('en')
    expect(messengerDirection('ar')).toBe('rtl')
    expect(messengerDirection('de')).toBe('ltr')
  })

  it('closes the messenger on Escape whenever panel has data-open, even without an opener', () => {
    const source = readFileSync(resolve(import.meta.dir, '../src/functions/loader.ts'), 'utf8')
    expect(source).toContain("if (event.key !== 'Escape' || !panel.hasAttribute('data-open')) return")
    expect(source).not.toContain("if (event.key !== 'Escape' || !opener) return")
  })
})

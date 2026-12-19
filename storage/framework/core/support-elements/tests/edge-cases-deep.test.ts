import { afterEach, describe, expect, it } from 'bun:test'
import { createCustomerTyping } from '../src/functions/customer-typing'
import { createSupport } from '../src/functions/loader'
import { messengerDate, messengerDirection, messengerLocale, messengerText } from '../src/functions/messenger-locale'
import { supportElementTags } from '../src/index'

const originalDocument = globalThis.document
const originalWindow = globalThis.window

afterEach(() => {
  if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document
  else globalThis.document = originalDocument
  if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window
  else globalThis.window = originalWindow
})

describe('support-elements edge cases', () => {
  describe('messengerLocale, messengerDirection, messengerDate, messengerText', () => {
    it('defaults to en for undefined or empty string and accepts supported locales', () => {
      expect(messengerLocale()).toBe('en')
      expect(messengerLocale('')).toBe('en')
      expect(messengerLocale('en')).toBe('en')
      expect(messengerLocale('de')).toBe('de')
      expect(messengerLocale('ar')).toBe('ar')
    })

    it('rejects unsupported locales and prototype-chain keys', () => {
      for (const bad of ['fr', 'en-US', 'AR', 'toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
        expect(() => messengerLocale(bad)).toThrow(/English \(en\), German \(de\), and Arabic \(ar\)/)
      }
    })

    it('returns rtl for Arabic and ltr for English/German', () => {
      expect(messengerDirection('ar')).toBe('rtl')
      expect(messengerDirection('en')).toBe('ltr')
      expect(messengerDirection('de')).toBe('ltr')
    })

    it('returns empty string for empty or invalid timestamps and formats valid ISO timestamps', () => {
      expect(messengerDate('en', '')).toBe('')
      expect(messengerDate('en', 'not-a-date')).toBe('')
      expect(messengerDate('de', '9999-99-99T99:99:99Z')).toBe('')

      const formattedEn = messengerDate('en', '2026-01-15T14:30:00Z')
      const formattedDe = messengerDate('de', '2026-01-15T14:30:00Z')
      const formattedAr = messengerDate('ar', '2026-01-15T14:30:00Z')
      expect(formattedEn.length).toBeGreaterThan(0)
      expect(formattedDe.length).toBeGreaterThan(0)
      expect(formattedAr.length).toBeGreaterThan(0)
    })

    it('resolves translations across locales and handles unknown keys without throwing', () => {
      const enTitle = messengerText('en', 'title')
      const deTitle = messengerText('de', 'title')
      const arTitle = messengerText('ar', 'title')
      expect(typeof enTitle).toBe('string')
      expect(typeof deTitle).toBe('string')
      expect(typeof arTitle).toBe('string')
      expect(typeof messengerText('en', 'nonexistent.deep.key')).toBe('string')
    })

    it('exports all 5 expected custom element tags', () => {
      expect(supportElementTags).toEqual([
        'hq-support-help-search',
        'hq-support-launcher',
        'hq-support-messenger',
        'hq-support-ticket-form',
        'hq-support-ticket-status',
      ])
    })
  })

  describe('createCustomerTyping SSR safety and state transitions', () => {
    it('does not throw in SSR/headless environments when document/window are undefined', () => {
      delete (globalThis as Record<string, unknown>).document
      delete (globalThis as Record<string, unknown>).window

      const calls: Array<{ path: string, body: Record<string, unknown>, keepalive?: boolean }> = []
      const typing = createCustomerTyping(async (path, options) => {
        calls.push({
          path,
          body: JSON.parse(String(options.body)),
          keepalive: options.keepalive,
        })
      })

      const unlisten = typing.listen()
      expect(typeof unlisten).toBe('function')

      typing.input('conv/123?a=1', true)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.path).toBe('/conversations/conv%2F123%3Fa%3D1/presence')
      expect(calls[0]!.body.state).toBe('composing')
      expect(calls[0]!.body.sequence).toBe(1)
      expect(calls[0]!.keepalive).toBe(false)

      typing.stop()
      expect(calls).toHaveLength(2)
      expect(calls[1]!.body.state).toBe('away')
      expect(calls[1]!.body.sequence).toBe(2)
      expect(calls[1]!.keepalive).toBe(true)

      // Calling stop again when already idle does not emit duplicate away
      typing.stop()
      expect(calls).toHaveLength(2)

      unlisten()
    })

    it('throttles composing pings within 4s window and emits away when switching conversations or clearing draft', () => {
      delete (globalThis as Record<string, unknown>).document
      const calls: Array<{ path: string, state: string, seq: number, tabId: string }> = []
      const typing = createCustomerTyping(async (path, options) => {
        const parsed = JSON.parse(String(options.body))
        calls.push({ path, state: parsed.state, seq: parsed.sequence, tabId: parsed.tabId })
      })

      typing.input('conv-a', true)
      typing.input('conv-a', true)
      typing.input('conv-a', true)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.state).toBe('composing')

      // Switching conversation emits away for previous and composing for new
      typing.input('conv-b', true)
      expect(calls).toHaveLength(3)
      expect(calls[1]!.path).toBe('/conversations/conv-a/presence')
      expect(calls[1]!.state).toBe('away')
      expect(calls[2]!.path).toBe('/conversations/conv-b/presence')
      expect(calls[2]!.state).toBe('composing')
      expect(calls[0]!.tabId).toBe(calls[2]!.tabId)

      // Clearing draft emits away
      typing.input('conv-b', false)
      expect(calls).toHaveLength(4)
      expect(calls[3]!.state).toBe('away')

      // Empty conversation is a no-op when already stopped
      typing.input('', true)
      expect(calls).toHaveLength(4)
    })

    it('stops immediately when document.visibilityState is hidden and swallows transport errors', async () => {
      ;(globalThis as Record<string, unknown>).document = { visibilityState: 'visible' }
      const calls: string[] = []
      const typing = createCustomerTyping(async (_path, options) => {
        const parsed = JSON.parse(String(options.body))
        calls.push(parsed.state)
        throw new Error('network down')
      })

      typing.input('conv-1', true)
      expect(calls).toEqual(['composing'])

      ;(globalThis as Record<string, unknown>).document = { visibilityState: 'hidden' }
      typing.input('conv-1', true)
      expect(calls).toEqual(['composing', 'away'])
    })
  })

  describe('createSupport validation and pre-boot lifecycle guards', () => {
    it('rejects empty/whitespace project IDs, invalid locales, and non-HTTP(S) endpoints', async () => {
      const controller = createSupport()

      await expect(controller.boot({ project: '' })).rejects.toThrow('A public project ID is required.')
      await expect(controller.boot({ project: '   \t\n ' })).rejects.toThrow('A public project ID is required.')
      await expect(controller.boot({ project: 'proj_1', locale: 'fr' })).rejects.toThrow(/English \(en\)/)
      await expect(controller.boot({ project: 'proj_1', endpoint: 'javascript:alert(1)' })).rejects.toThrow('Support URL must use HTTP or HTTPS.')
      await expect(controller.boot({ project: 'proj_1', endpoint: 'data:text/html,<h1>hi</h1>' })).rejects.toThrow('Support URL must use HTTP or HTTPS.')
      await expect(controller.boot({ project: 'proj_1', endpoint: 'ftp://example.com' })).rejects.toThrow('Support URL must use HTTP or HTTPS.')
    })

    it('throws before boot for open, close, update, and track, and validates track event names', async () => {
      const controller = createSupport()

      expect(() => controller.open()).toThrow('Boot support before using this method.')
      expect(() => controller.close()).toThrow('Boot support before using this method.')
      await expect(controller.update({ locale: 'de' })).rejects.toThrow('Boot support before using this method.')
      await expect(controller.track('')).rejects.toThrow('Tracking requires an event name.')
      await expect(controller.track('   ')).rejects.toThrow('Tracking requires an event name.')
      await expect(controller.track('clicked_cta')).rejects.toThrow('Boot support before using this method.')

      // shutdown is idempotent even before boot
      expect(() => controller.shutdown()).not.toThrow()
      expect(() => controller.shutdown()).not.toThrow()
    })

    it('registers and unregisters event listeners cleanly via on()', () => {
      const controller = createSupport()
      const seen: string[] = []
      const off = controller.on('ready', () => seen.push('ready'))
      expect(typeof off).toBe('function')
      off()
      expect(seen).toEqual([])
    })
  })
})

it('unmounting a composer clears typing presence once and allows immediate re-entry', () => {
  const states: string[] = []
  const typing = createCustomerTyping(async (_path, options) => {
    states.push(JSON.parse(String(options.body)).state)
  })
  const unlisten = typing.listen()
  typing.input('ticket', true)
  unlisten()
  unlisten()
  const cleanup = typing.listen()
  typing.input('ticket', true)
  cleanup()
  expect(states).toEqual(['composing', 'away', 'composing', 'away'])
})

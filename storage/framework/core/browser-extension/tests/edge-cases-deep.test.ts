import type { ExtensionConfig } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { imageSize } from '../src/firefox-previews'
import { contentScriptOut, generateManifest } from '../src/manifest'
import { formatPublishPlan, isTargetConfigured, missingCredentials, planExtensionPublish } from '../src/publish-plan'
import { archiveSigningArgs, resolveSafariPlatforms, safariAppName, safariPackagerArgs } from '../src/safari'
import { sanitizeExtensionHtml } from '../src/sanitize'
import { buildWebKitLists, cosmeticSelectorProblem, isWebKitRegex, regexFilterToWebKit, WebKitUnsupportedError } from '../src/webkit'
import { chromeApisUsed, webkitBridgeSource, wrapForWebKit } from '../src/webkit-scripts'

const originalWebkit = (globalThis as Record<string, unknown>).webkit
const originalStacksWebKit = (globalThis as Record<string, unknown>).__stacksWebKit

afterEach(() => {
  if (originalWebkit === undefined) delete (globalThis as Record<string, unknown>).webkit
  else (globalThis as Record<string, unknown>).webkit = originalWebkit
  if (originalStacksWebKit === undefined) delete (globalThis as Record<string, unknown>).__stacksWebKit
  else (globalThis as Record<string, unknown>).__stacksWebKit = originalStacksWebKit
})

describe('@stacksjs/browser-extension deep edge cases', () => {
  describe('sanitizeExtensionHtml', () => {
    it('strips inline scripts that try to spoof src via data-src or similar attributes', () => {
      const html = [
        '<script data-src="popup.js">evil()</script>',
        '<script xsrc="/popup.js">evil2()</script>',
        '<script src="/popup.js"></script>',
      ].join('\n')

      const out = sanitizeExtensionHtml(html, ['popup.js'])
      expect(out).not.toContain('evil()')
      expect(out).not.toContain('evil2()')
      expect(out).toContain('<script src="popup.js"></script>')
    })

    it('normalizes leading slashes in ownScripts and rewrites styles/icons to relative paths', () => {
      const html = [
        '<!-- stx SEO Tags -->\n<meta name="description" content="dev">',
        '<meta charset="utf-8">',
        '<link rel="stylesheet" href="/styles.css">',
        '<link rel="icon" href="/icons/icon-16.png">',
        '<style>body { color: red }</style>',
        '<script src="/popup.js"></script>',
      ].join('\n')

      const out = sanitizeExtensionHtml(html, ['/popup.js', ''])
      expect(out).not.toContain('stx SEO Tags')
      expect(out).not.toContain('<style>')
      expect(out).toContain('href="styles.css"')
      expect(out).toContain('href="icons/icon-16.png"')
      expect(out).toContain('src="popup.js"')
    })
  })

  describe('webkit regex & cosmetic selector validation', () => {
    it('rejects dangling trailing backslashes and unbalanced parentheses in isWebKitRegex', () => {
      expect(isWebKitRegex('foo\\')).toBe(false)
      expect(isWebKitRegex('foo(bar')).toBe(false)
      expect(isWebKitRegex('foo)bar')).toBe(false)
      expect(isWebKitRegex('((a)')).toBe(false)
      expect(isWebKitRegex(')(a)')).toBe(false)
      expect(isWebKitRegex('[a-z')).toBe(false)
      expect(isWebKitRegex('foo\\(bar\\)')).toBe(true)
      expect(isWebKitRegex('(foo)(bar)')).toBe(true)
      expect(isWebKitRegex('[(]foo[)]')).toBe(true)
    })

    it('rejects dangling trailing backslash in regexFilterToWebKit', () => {
      expect(() => regexFilterToWebKit('abc\\')).toThrow(WebKitUnsupportedError)
    })

    it('detects mismatched brackets, case-insensitive procedural pseudos, and allows escaped quotes in cosmeticSelectorProblem', () => {
      expect(cosmeticSelectorProblem('div[foo)')).toContain('unbalanced')
      expect(cosmeticSelectorProblem('div:not([foo)]')).toContain('unbalanced')
      expect(cosmeticSelectorProblem('div:HAS-TEXT(Sponsored)')).toContain('procedural')
      expect(cosmeticSelectorProblem('   ')).toContain('empty')
      expect(cosmeticSelectorProblem('a[title="foo\\"bar"]')).toBeNull()
      expect(cosmeticSelectorProblem('a[title=\'it\\\'s ok\']')).toBeNull()
      expect(cosmeticSelectorProblem('div.ad\\:special[data-x="(1)"]')).toBeNull()
    })

    it('validates selectorsPerRule to prevent infinite chunk loops on 0, negative, NaN, or float', () => {
      for (const bad of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        expect(() => buildWebKitLists([{ id: 'c', cosmetic: [{ selector: '.ad' }] }], { selectorsPerRule: bad }))
          .toThrow('selectorsPerRule')
      }
    })
  })

  describe('webkitBridgeSource runtime & wrapForWebKit', () => {
    it('extracts chrome/browser APIs including optional chaining and skips page world wrapping', () => {
      const code = 'chrome?.storage?.local.get("a"); browser.runtime.sendMessage({}); notchrome.tabs.query()'
      expect(chromeApisUsed(code)).toEqual(['runtime.sendMessage', 'storage.local'])

      const pageWrapped = wrapForWebKit(code, { handler: 'ext', world: 'page' })
      expect(pageWrapped.bridged).toBe(false)
      expect(pageWrapped.source).toBe(code)
      expect(pageWrapped.unsupportedApis).toEqual(['runtime.sendMessage', 'storage.local'])

      const isolated = wrapForWebKit(code, { handler: 'ext', world: 'isolated' })
      expect(isolated.bridged).toBe(true)
      expect(isolated.unsupportedApis).toEqual([])
    })

    it('safely handles prototype-chain storage areas, defaults merging, and runtime.lastError in bridge', async () => {
      const posted: Array<Record<string, unknown>> = []
      ;(globalThis as Record<string, unknown>).webkit = {
        messageHandlers: {
          edgeBridge: {
            postMessage(body: Record<string, unknown>) {
              posted.push(body)
              if (body.api === 'storage.get') return Promise.resolve({ existing: 42 })
              if (body.api === 'runtime.sendMessage') return Promise.reject(new Error('host rejected'))
              return Promise.resolve(null)
            },
          },
        },
      }

      // eslint-disable-next-line no-new-func
      const chrome = new Function(`return ${webkitBridgeSource('edgeBridge')}`)() as any
      const registry = (globalThis as Record<string, any>).__stacksWebKit.edgeBridge

      // Storage get merges defaults when object keys are passed
      const merged = await chrome.storage.local.get({ existing: 1, missing: 'fallback' })
      expect(merged).toEqual({ existing: 42, missing: 'fallback' })

      // Prototype-chain area names in storage.changed must not throw
      const allChanges: Array<[unknown, string]> = []
      chrome.storage.onChanged.addListener((changes: unknown, area: string) => allChanges.push([changes, area]))
      expect(() => registry.dispatch({ type: 'storage.changed', area: 'toString', changes: { k: { newValue: 1 } } })).not.toThrow()
      expect(() => registry.dispatch({ type: 'storage.changed', area: 'constructor', changes: {} })).not.toThrow()
      expect(allChanges).toHaveLength(2)

      // Callback-style sendMessage exposes runtime.lastError only during callback execution
      let seenError: string | undefined
      await new Promise<void>((resolve) => {
        chrome.runtime.sendMessage({ ping: true }, () => {
          seenError = chrome.runtime.lastError?.message
          resolve()
        })
      })
      expect(seenError).toBe('host rejected')
      expect(chrome.runtime.lastError).toBeUndefined()

      // Non-object / unknown dispatch events return undefined without throwing
      expect(registry.dispatch(null)).toBeUndefined()
      expect(registry.dispatch({ type: 'unknown' })).toBeUndefined()
    })
  })

  describe('firefox-previews imageSize binary edge cases', () => {
    it('reads exact 24-byte PNG header and respects non-zero Uint8Array byteOffset', () => {
      const backing = new Uint8Array(32)
      const slice = backing.subarray(4, 28)
      const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength)
      view.setUint32(0, 0x89504E47)
      view.setUint32(16, 640)
      view.setUint32(20, 480)
      expect(imageSize(slice)).toEqual({ width: 640, height: 480 })
    })

    it('parses JPEG with 0xFF padding bytes and standalone RST markers', () => {
      const bytes = new Uint8Array([
        0xFF, 0xD8,
        0xFF, 0xFF, 0xFF, 0xD0, // fill bytes + RST0
        0xFF, 0xC0, 0x00, 0x11, 0x08,
        0x03, 0x20, // height = 800
        0x05, 0x00, // width = 1280
        0x03, 0, 0, 0,
      ])
      expect(imageSize(bytes)).toEqual({ width: 1280, height: 800 })
    })

    it('returns undefined cleanly on malformed JPEG lengths (< 2), truncated SOF, or EOI/SOS without SOF', () => {
      // Malformed segment length 0 and 1 must not loop or misread
      expect(imageSize(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBeUndefined()
      expect(imageSize(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBeUndefined()
      // Truncated SOF0
      expect(imageSize(new Uint8Array([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08]))).toBeUndefined()
      // SOS before SOF
      expect(imageSize(new Uint8Array([0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x08, 0, 0, 0, 0, 0, 0]))).toBeUndefined()
      // Empty / tiny buffers
      expect(imageSize(new Uint8Array([]))).toBeUndefined()
      expect(imageSize(new Uint8Array([0x89, 0x50, 0x4E, 0x47]))).toBeUndefined()
    })
  })

  describe('publish-plan, manifest, and safari helpers', () => {
    it('treats whitespace-only env vars as missing credentials and formats publish plans', () => {
      const config: ExtensionConfig = {
        name: 'Test Ext',
        description: 'Desc',
        geckoId: 'ext@example.com',
        chromeWebStore: { itemId: 'abc', publisherId: 'pub' },
        firefoxAddons: {},
        safariBundleId: 'com.example.ext',
        safariTeamId: 'TEAM123',
      }

      expect(isTargetConfigured(config, 'chrome')).toBe(true)
      expect(isTargetConfigured(config, 'firefox')).toBe(true)
      expect(isTargetConfigured(config, 'safari')).toBe(true)
      expect(missingCredentials('chrome', { CHROME_WEB_STORE_ACCESS_TOKEN: '   \t ' })).toEqual(['CHROME_WEB_STORE_SERVICE_ACCOUNT_PATH'])

      const plan = planExtensionPublish(config, {
        CHROME_WEB_STORE_ACCESS_TOKEN: 'tok',
        AMO_JWT_ISSUER: 'iss',
        AMO_JWT_SECRET: '  ',
      })
      expect(plan[0]).toEqual({ target: 'chrome', publish: true })
      expect(plan[1]!.publish).toBe(false)
      expect(plan[1]!.reason).toBe('missing-credentials')
      expect(plan[1]!.detail).toContain('AMO_JWT_SECRET')
      expect(plan[2]!.publish).toBe(false)

      const formatted = formatPublishPlan(plan)
      expect(formatted).toContain('chrome: publishing')
      expect(formatted).toContain('firefox: skipped')
    })

    it('handles contentScriptOut extensions and Safari name/platform/signing helpers', () => {
      expect(contentScriptOut('src/content/inject.mts')).toBe('inject.js')
      expect(contentScriptOut('src/content/inject.tsx')).toBe('inject.js')
      expect(contentScriptOut('src/content/inject.ts', 'custom/out.js')).toBe('custom/out.js')

      const baseConfig: ExtensionConfig = { name: 'My-Cool App! 2', description: 'D' }
      expect(safariAppName(baseConfig)).toBe('MyCoolApp2')
      expect(() => safariAppName({ name: '🚀✨!!!', description: 'D' })).toThrow('cannot derive an app name')
      expect(resolveSafariPlatforms(baseConfig, ['ios', 'macos', 'ios'])).toEqual(['ios', 'macos'])
      expect(safariPackagerArgs('in', 'proj', 'App', 'com.a.b', ['ios'])).toContain('--ios-only')
      expect(safariPackagerArgs('in', 'proj', 'App', 'com.a.b', ['macos', 'ios'])).not.toContain('--macos-only')
      expect(archiveSigningArgs('ios')).toEqual(['CODE_SIGNING_ALLOWED=NO'])
      expect(archiveSigningArgs('macos')).toContain('CODE_SIGN_IDENTITY=-')

      // Safari strips minimum_chrome_version and type: module
      const safariManifest = generateManifest(
        { name: 'X', description: 'Y', background: 'src/bg.ts', manifest: { minimumChromeVersion: '120' } },
        { version: '1.2.3', target: 'safari', format: 'esm' },
      )
      expect(safariManifest.minimum_chrome_version).toBeUndefined()
      expect(safariManifest.background).toEqual({ service_worker: 'background.js' })
      expect(safariManifest.browser_specific_settings).toEqual({ safari: { strict_min_version: '18.4' } })
    })
  })
})

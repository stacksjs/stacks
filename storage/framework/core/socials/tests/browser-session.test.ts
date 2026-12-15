import { describe, expect, test } from 'bun:test'
import { launch } from '@stacksjs/testing/browser'
import {
  assertValidBrowserProfileName,
  BrowserSessionChallengeError,
  createCraftWebviewHost,
  DEFAULT_CHALLENGE_RULES,
  isBrowserSessionDriver,
  isValidBrowserProfileName,
  memoryBrowserSessionHoldStore,
  openWebviewSession,
  removeWebviewProfile,
  type BrowserSessionHold,
  type CraftWindowLike,
  type CraftWindowManagerLike,
  type SocialBrowserSessionDriver,
  type WebviewAutomationHost,
  type WebviewOpenOptions,
  type WebviewWindowHandle,
} from '../src'

function createFakeHost(overrides?: {
  onEval?: (code: string, handle: FakeWindowHandle) => unknown
}) {
  const opened: WebviewOpenOptions[] = []
  const removedStores: string[] = []
  const handles: FakeWindowHandle[] = []

  class FakeWindowHandle implements WebviewWindowHandle {
    readonly id: string
    url: string
    visible: boolean
    focused = false
    closed = false
    destroyed = false
    loadedUrls: string[] = []
    evalCalls: string[] = []

    constructor(opts: WebviewOpenOptions) {
      this.id = opts.id ?? `win_${handles.length + 1}`
      this.url = opts.url
      this.visible = !opts.headless
    }

    async loadURL(url: string): Promise<void> {
      this.url = url
      this.loadedUrls.push(url)
    }

    async reload(): Promise<void> {
      this.loadedUrls.push(this.url)
    }

    async show(): Promise<void> {
      this.visible = true
    }

    async hide(): Promise<void> {
      this.visible = false
    }

    async focus(): Promise<void> {
      this.focused = true
    }

    async close(): Promise<void> {
      this.closed = true
    }

    async destroy(): Promise<void> {
      this.closed = true
      this.destroyed = true
    }

    async executeJavaScript<T = unknown>(code: string): Promise<T> {
      this.evalCalls.push(code)
      if (overrides?.onEval)
        return overrides.onEval(code, this) as T
      if (code.includes('document.readyState'))
        return 'complete' as T
      if (code.includes('location.href') && code.includes('bodyText'))
        return { url: this.url, matchedSelectors: [], bodyText: 'Welcome home' } as T
      if (code.includes('location.href'))
        return this.url as T
      return undefined as T
    }
  }

  const host: WebviewAutomationHost = {
    async openWindow(options) {
      opened.push(options)
      const handle = new FakeWindowHandle(options)
      handles.push(handle)
      return handle
    },
    async removeDataStore(profile) {
      removedStores.push(profile)
    },
  }

  return { host, opened, removedStores, handles }
}

describe('browser-session driver contract (#3372)', () => {
  test('validates isolated profile names to match Craft dataStore rules', () => {
    expect(isValidBrowserProfileName('postline-x.account_1')).toBe(true)
    expect(isValidBrowserProfileName('a')).toBe(true)
    expect(isValidBrowserProfileName('a'.repeat(64))).toBe(true)
    expect(isValidBrowserProfileName('')).toBe(false)
    expect(isValidBrowserProfileName('a'.repeat(65))).toBe(false)
    expect(isValidBrowserProfileName('../escape')).toBe(false)
    expect(isValidBrowserProfileName('has space')).toBe(false)
    expect(isValidBrowserProfileName('slash/name')).toBe(false)
    expect(() => assertValidBrowserProfileName('../bad')).toThrow(/profile name/i)
  })

  test('detects browser-session drivers separately from API drivers', () => {
    const browserDriver: SocialBrowserSessionDriver = {
      provider: 'twitter',
      authMode: 'browser-session',
      checkSession: async profile => ({ profile: profile.id, status: 'ready' }),
      openForSignIn: async () => {},
      clearSession: async () => {},
    }
    expect(isBrowserSessionDriver(browserDriver)).toBe(true)
    expect(isBrowserSessionDriver({ provider: 'twitter', publish: async () => ({}) })).toBe(false)
    expect(isBrowserSessionDriver(null)).toBe(false)
    expect(isBrowserSessionDriver({ provider: 'twitter', authMode: 'browser-session' })).toBe(false)
  })

  test('memoryBrowserSessionHoldStore stores, reads, and clears holds per profile', async () => {
    const store = memoryBrowserSessionHoldStore()
    const hold: BrowserSessionHold = {
      reason: 'challenge',
      detectedAt: '2026-12-16T00:00:00.000Z',
      url: 'https://example.test/challenge',
      ruleId: 'captcha-iframe',
      detail: 'CAPTCHA challenge detected',
    }
    expect(await store.get('acct-1')).toBeNull()
    await store.set('acct-1', hold)
    expect(await store.get('acct-1')).toEqual(hold)
    expect(await store.get('acct-2')).toBeNull()
    await store.clear('acct-1')
    expect(await store.get('acct-1')).toBeNull()
  })
})

describe('Craft webview host adapter (#3372)', () => {
  test('always enables untrustedContent and named dataStore, and destroys tracked windows before removing data store', async () => {
    const events: string[] = []
    const createCalls: Array<Record<string, unknown>> = []

    const manager: CraftWindowManagerLike = {
      async create(options) {
        createCalls.push({ ...options })
        const id = options.id ?? 'craft_1'
        const win: CraftWindowLike = {
          id,
          async loadURL(url) { events.push(`load:${id}:${url}`) },
          async reload() { events.push(`reload:${id}`) },
          async show() { events.push(`show:${id}`) },
          async hide() { events.push(`hide:${id}`) },
          async focus() { events.push(`focus:${id}`) },
          async close() { events.push(`close:${id}`) },
          async destroy() { events.push(`destroy:${id}`) },
          async executeJavaScript<T = unknown>() { return 'complete' as T },
        }
        return win
      },
      async removeDataStore(name) {
        events.push(`removeDataStore:${name}`)
      },
    }

    const host = createCraftWebviewHost(manager)
    const handle = await host.openWindow({
      url: 'https://example.test/home',
      profile: 'x-owner-1',
      title: 'X Session',
      headless: true,
      untrustedContent: true,
    })

    expect(createCalls).toEqual([{
      url: 'https://example.test/home',
      dataStore: 'x-owner-1',
      untrustedContent: true,
      headless: true,
      title: 'X Session',
    }])
    expect(handle.id).toBe('craft_1')

    await removeWebviewProfile(host, 'x-owner-1')
    expect(events).toEqual(['destroy:craft_1', 'removeDataStore:x-owner-1'])
  })

  test('rejects invalid URLs and disallowed origins before opening or navigating', async () => {
    const { host, opened } = createFakeHost()
    await expect(openWebviewSession({
      host,
      profile: 'valid-profile',
      url: 'javascript:alert(1)',
    })).rejects.toThrow(/http|https/i)
    expect(opened).toHaveLength(0)

    const session = await openWebviewSession({
      host,
      profile: 'valid-profile',
      url: 'https://example.test/home',
      allowedOrigins: ['https://example.test'],
    })
    await expect(session.navigate('https://evil.example/phish')).rejects.toThrow(/origin/i)
    await session.close()
  })
})

describe('challenge detection, hold persistence, and human handoff (#3372)', () => {
  test('stops immediately on challenge, persists a hold, hands the window to a person, and blocks subsequent automated actions until cleared', async () => {
    const holdStore = memoryBrowserSessionHoldStore()
    let onChallengePage = false
    const { host, handles } = createFakeHost({
      onEval(code, handle) {
        if (code.includes('document.readyState'))
          return 'complete'
        if (code.includes('bodyText')) {
          return {
            url: handle.url,
            matchedSelectors: onChallengePage ? ['iframe[src*="arkoselabs"]'] : [],
            bodyText: onChallengePage ? 'Please verify you are human to continue' : 'Home timeline',
          }
        }
        return true
      },
    })

    const session = await openWebviewSession({
      host,
      profile: 'owner-x',
      url: 'https://example.test/home',
      headless: true,
      holdStore,
    })
    const win = handles[0]!
    expect(win.visible).toBe(false)
    expect(DEFAULT_CHALLENGE_RULES.length).toBeGreaterThan(0)

    onChallengePage = true
    let caught: unknown
    try {
      await session.navigate('https://example.test/compose')
    }
    catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(BrowserSessionChallengeError)
    const challengeError = caught as BrowserSessionChallengeError
    expect(challengeError.profile).toBe('owner-x')
    expect(challengeError.hold.reason).toBe('challenge')
    expect(challengeError.handedOff).toBe(true)

    // Window was handed to a person (shown and focused), and hold was persisted.
    expect(win.visible).toBe(true)
    expect(win.focused).toBe(true)
    expect(await holdStore.get('owner-x')).toEqual(challengeError.hold)

    // Further automated actions are refused immediately without touching the page.
    const evalsBefore = win.evalCalls.length
    await expect(session.click('button[type="submit"]')).rejects.toBeInstanceOf(BrowserSessionChallengeError)
    expect(win.evalCalls.length).toBe(evalsBefore)

    // After the person resolves the challenge and clears the hold, automation resumes.
    onChallengePage = false
    await session.clearHold()
    expect(await holdStore.get('owner-x')).toBeNull()
    await expect(session.assertNoChallenge()).resolves.toBeUndefined()

    await removeWebviewProfile(host, 'owner-x', holdStore)
  })

  test('detects session loss via custom rules and refuses to bypass it', async () => {
    const holdStore = memoryBrowserSessionHoldStore()
    const { host, handles } = createFakeHost({
      onEval(code, handle) {
        if (code.includes('document.readyState'))
          return 'complete'
        if (code.includes('bodyText'))
          return { url: handle.url, matchedSelectors: [], bodyText: 'Sign in to continue' }
        return true
      },
    })

    const session = await openWebviewSession({
      host,
      profile: 'owner-session',
      url: 'https://example.test/home',
      holdStore,
      extraChallengeRules: [{
        id: 'signed-out-login',
        reason: 'session-lost',
        detail: 'Session redirected to sign-in',
        urlPatterns: ['/i/flow/login'],
      }],
    })

    await expect(session.navigate('https://example.test/i/flow/login')).rejects.toMatchObject({
      name: 'BrowserSessionChallengeError',
      hold: { reason: 'session-lost', ruleId: 'signed-out-login' },
    })
    expect(handles[0]!.visible).toBe(true)
    await session.close()
  })

  test('refuses headless startup while a persisted hold is active, and allows interactive open for sign-in', async () => {
    const holdStore = memoryBrowserSessionHoldStore()
    await holdStore.set('held-profile', {
      reason: 'challenge',
      detectedAt: '2026-12-16T00:00:00.000Z',
      ruleId: 'captcha-iframe',
      detail: 'Human verification required',
    })

    const { host, opened } = createFakeHost()
    await expect(openWebviewSession({
      host,
      profile: 'held-profile',
      url: 'https://example.test/home',
      headless: true,
      holdStore,
    })).rejects.toBeInstanceOf(BrowserSessionChallengeError)
    expect(opened).toHaveLength(0)

    // Opening interactively (headless: false) lets a person sign in / resolve the hold.
    const interactive = await openWebviewSession({
      host,
      profile: 'held-profile',
      url: 'https://example.test/home',
      headless: false,
      holdStore,
    })
    expect(opened).toHaveLength(1)
    expect(opened[0]!.headless).toBe(false)
    await interactive.clearHold()
    await interactive.close()
  })

  test('enforces setFileInput validation and maxFileBytes cap before touching the page', async () => {
    const { host } = createFakeHost()
    const session = await openWebviewSession({
      host,
      profile: 'upload-guard',
      url: 'https://example.test/compose',
      maxFileBytes: 8,
    })

    await expect(session.setFileInput('#media', [])).rejects.toThrow(/at least one file/i)
    await expect(session.setFileInput('#media', [{
      name: 'big.png',
      bytes: new Uint8Array(16),
      mimeType: 'image/png',
    }])).rejects.toThrow(/maxFileBytes/i)
    await session.close()
  })
})

const hasChrome = Boolean(process.env.CHROME_PATH || Bun.which('google-chrome') || Bun.which('chromium') || await Bun.file('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome').exists())

describe.skipIf(!hasChrome)('webview automation primitive in real Chromium against loopback (#3372)', () => {
  test('drives navigate, wait, act, setFileInput, response capture (fetch & XHR), and challenge handoff end-to-end', async () => {
    let uploadedFilename = ''
    let uploadedBytes = 0
    let uploadedMime = ''

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/app') {
          return new Response(`<!doctype html>
<html>
<body>
  <h1 id="heading">Composer</h1>
  <form id="compose">
    <textarea id="draft" name="draft"></textarea>
    <div id="rich" contenteditable="true"></div>
    <input id="media" type="file" accept="image/png" />
    <span id="file-status">none</span>
    <button id="post-btn" type="button">Post</button>
    <button id="xhr-btn" type="button">Load XHR</button>
  </form>
  <div id="result"></div>
  <script>
    const media = document.getElementById('media')
    media.addEventListener('change', () => {
      const f = media.files && media.files[0]
      document.getElementById('file-status').textContent = f ? f.name + ':' + f.size + ':' + f.type : 'none'
    })
    document.getElementById('post-btn').addEventListener('click', async () => {
      const fd = new FormData()
      fd.set('draft', document.getElementById('draft').value)
      fd.set('rich', document.getElementById('rich').textContent)
      if (media.files && media.files[0]) fd.set('file', media.files[0])
      const res = await fetch('/api/publish', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer secret-do-not-capture' },
        body: fd,
      })
      const data = await res.json()
      document.getElementById('result').textContent = 'posted:' + data.id + ':' + data.draft
    })
    document.getElementById('xhr-btn').addEventListener('click', () => {
      const xhr = new XMLHttpRequest()
      xhr.open('GET', '/api/timeline?limit=2')
      xhr.send()
    })
    setTimeout(() => {
      const badge = document.createElement('div')
      badge.id = 'async-ready'
      badge.textContent = 'ready'
      document.body.appendChild(badge)
    }, 60)
  </script>
</body>
</html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        if (url.pathname === '/api/publish' && req.method === 'POST') {
          const form = await req.formData()
          const file = form.get('file')
          if (file instanceof File) {
            uploadedFilename = file.name
            uploadedBytes = file.size
            uploadedMime = file.type
          }
          return Response.json(
            { id: 'post_42', draft: String(form.get('draft') ?? ''), rich: String(form.get('rich') ?? '') },
            { headers: { 'Set-Cookie': 'sid=super-secret; HttpOnly', 'X-Trace-Id': 'trace-99' } },
          )
        }
        if (url.pathname === '/api/timeline') {
          return Response.json({ items: [{ id: '1' }, { id: '2' }] })
        }
        if (url.pathname === '/challenge') {
          return new Response(`<!doctype html>
<html><body>
  <h1>Security check</h1>
  <p>Verify you are human before continuing.</p>
</body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const browser = await launch()
    const shownEvents: string[] = []
    const holdStore = memoryBrowserSessionHoldStore()
    try {
      const { cdp } = browser
      const cdpHost: WebviewAutomationHost = {
        async openWindow(opts) {
          await cdp.send('Page.navigate', { url: opts.url })
          return {
            id: opts.id ?? 'cdp_1',
            async loadURL(nextUrl) {
              await cdp.send('Page.navigate', { url: nextUrl })
            },
            async show() { shownEvents.push('show') },
            async focus() { shownEvents.push('focus') },
            async close() {},
            async executeJavaScript<T = unknown>(code: string) {
              return await cdp.evaluate<T>(code)
            },
          }
        },
      }

      const origin = server.url.origin
      const session = await openWebviewSession({
        host: cdpHost,
        profile: 'loopback-test-1',
        url: `${origin}/app`,
        allowedOrigins: [origin],
        holdStore,
      })

      await session.waitForSelector('#async-ready')
      await session.startResponseCapture({ url: '/api/' })

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
      await session.run([
        { type: 'fill', selector: '#draft', value: 'Hello from Stacks webview' },
        { type: 'fill', selector: '#rich', value: 'Rich body' },
        { type: 'setFiles', selector: '#media', files: [{ name: 'photo.png', bytes: pngBytes, mimeType: 'image/png' }] },
      ])

      expect(await session.evaluate<string>(`document.getElementById('file-status').textContent`)).toBe('photo.png:12:image/png')

      await session.click('#post-btn')
      const publishRes = await session.waitForResponse({ url: '/api/publish', method: 'POST' })
      expect(publishRes.status).toBe(200)
      expect(publishRes.source).toBe('fetch')
      expect(JSON.parse(publishRes.body)).toEqual({ id: 'post_42', draft: 'Hello from Stacks webview', rich: 'Rich body' })
      expect(publishRes.headers['x-trace-id']).toBe('trace-99')
      expect(publishRes.headers['set-cookie']).toBeUndefined()
      expect(uploadedFilename).toBe('photo.png')
      expect(uploadedBytes).toBe(12)
      expect(uploadedMime).toBe('image/png')

      await session.click('#xhr-btn')
      const xhrRes = await session.waitForResponse({ url: '/api/timeline', method: 'GET' })
      expect(xhrRes.status).toBe(200)
      expect(xhrRes.source).toBe('xhr')
      expect(JSON.parse(xhrRes.body)).toEqual({ items: [{ id: '1' }, { id: '2' }] })

      const drained = await session.readCapturedResponses({ clear: true })
      expect(drained.length).toBeGreaterThanOrEqual(2)
      expect(await session.readCapturedResponses()).toEqual([])
      await session.stopResponseCapture()

      // Navigating to a challenge page halts immediately, persists a hold, and hands off to the human.
      await expect(session.navigate(`${origin}/challenge`)).rejects.toBeInstanceOf(BrowserSessionChallengeError)
      expect(shownEvents).toEqual(['show', 'focus'])
      const persistedHold = await holdStore.get('loopback-test-1')
      expect(persistedHold?.reason).toBe('challenge')
      expect(persistedHold?.url).toBe(`${origin}/challenge`)

      await session.close()
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})

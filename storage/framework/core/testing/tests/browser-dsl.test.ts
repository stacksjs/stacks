import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'bun:test'
import type { BrowserDriver } from '../src/browser'
import { Browser, Cdp, createCdpBrowserDriver } from '../src/browser'

interface MockPageState {
  url: string
  title: string
  bodyText: string
  elements: Map<string, {
    text: string
    visible: boolean
    value: string
    checked: boolean
    files: string[]
  }>
  actions: string[]
  closed: boolean
}

function createMockDriver(initial?: Partial<MockPageState>): { driver: BrowserDriver, state: MockPageState } {
  const state: MockPageState = {
    url: initial?.url ?? 'http://localhost:3000/',
    title: initial?.title ?? 'Home',
    bodyText: initial?.bodyText ?? 'Welcome to Stacks',
    elements: initial?.elements ?? new Map(),
    actions: [],
    closed: false,
  }

  const getEl = (selector: string) => {
    const el = state.elements.get(selector)
    if (!el)
      throw new Error(`Element not found: ${selector}`)
    return el
  }

  const driver: BrowserDriver = {
    async navigate(url) {
      state.url = url
      state.actions.push(`visit:${url}`)
    },
    async evaluate<T = string>(expression: string): Promise<T> {
      state.actions.push(`eval:${expression}`)
      return '' as T
    },
    async click(selector, text) {
      state.actions.push(text ? `click:${selector}:${text}` : `click:${selector}`)
    },
    async press(buttonTextOrSelector) {
      state.actions.push(`press:${buttonTextOrSelector}`)
    },
    async clickLink(text) {
      state.actions.push(`clickLink:${text}`)
    },
    async type(selector, text) {
      const el = getEl(selector)
      el.value += text
      state.actions.push(`type:${selector}:${text}`)
    },
    async clear(selector) {
      const el = getEl(selector)
      el.value = ''
      state.actions.push(`clear:${selector}`)
    },
    async select(selector, value) {
      const el = getEl(selector)
      el.value = value
      state.actions.push(`select:${selector}:${value}`)
    },
    async check(selector, checked) {
      const el = getEl(selector)
      el.checked = checked
      state.actions.push(`${checked ? 'check' : 'uncheck'}:${selector}`)
    },
    async attach(selector, filePath) {
      const el = getEl(selector)
      el.files.push(filePath)
      state.actions.push(`attach:${selector}:${filePath}`)
    },
    async keys(selector, keyList) {
      state.actions.push(`keys:${selector}:${keyList.join(',')}`)
    },
    async screenshot(filePath) {
      state.actions.push(`screenshot:${filePath}`)
    },
    async getUrl() {
      return state.url
    },
    async getTitle() {
      return state.title
    },
    async getBodyText() {
      return state.bodyText
    },
    async getElementText(selector) {
      return state.elements.get(selector)?.text ?? null
    },
    async isVisible(selector) {
      return state.elements.get(selector)?.visible ?? false
    },
    async exists(selector) {
      return state.elements.has(selector)
    },
    async getInputValue(selector) {
      return state.elements.get(selector)?.value ?? null
    },
    async isChecked(selector) {
      const el = state.elements.get(selector)
      return el ? el.checked : null
    },
    async close() {
      state.closed = true
    },
  }

  return { driver, state }
}

const TEMP_SCREENSHOT = join(tmpdir(), `stacks-browser-dsl-${process.pid}.png`)

afterAll(() => {
  if (existsSync(TEMP_SCREENSHOT))
    rmSync(TEMP_SCREENSHOT, { force: true })
})

describe('Browser Dusk-style E2E DSL', () => {
  it('supports navigation, input, form controls, keys, and screenshot', async () => {
    const { driver, state } = createMockDriver({
      url: 'http://localhost:3000/login',
      title: 'Sign In - Stacks',
      bodyText: 'Sign in to your account',
      elements: new Map([
        ['#email', { text: '', visible: true, value: 'old@example.com', checked: false, files: [] }],
        ['#role', { text: '', visible: true, value: 'member', checked: false, files: [] }],
        ['#remember', { text: '', visible: true, value: 'on', checked: false, files: [] }],
        ['#avatar', { text: '', visible: true, value: '', checked: false, files: [] }],
        ['.alert', { text: 'Welcome back, Ada!', visible: true, value: '', checked: false, files: [] }],
      ]),
    })

    const browser = new Browser(driver, { baseUrl: 'http://localhost:3000' })

    await browser.visit('/login?redirect=/dashboard&tab=email')
    await browser.clear('#email')
    await browser.type('#email', 'ada@example.com')
    await browser.assertInputValue('#email', 'ada@example.com')

    await browser.select('#role', 'admin')
    await browser.assertInputValue('#role', 'admin')

    await browser.assertNotChecked('#remember')
    await browser.check('#remember')
    await browser.assertChecked('#remember')
    await browser.uncheck('#remember')
    await browser.assertNotChecked('#remember')

    await browser.attach('#avatar', '/tmp/photo.png')
    expect(state.elements.get('#avatar')?.files).toEqual(['/tmp/photo.png'])

    await browser.keys('#email', 'Enter', 'Tab')
    await browser.click('#submit')
    await browser.press('Sign in')
    await browser.clickLink('Forgot password?')
    await browser.screenshot('/tmp/login.png')

    expect(state.actions).toContain('visit:http://localhost:3000/login?redirect=/dashboard&tab=email')
    expect(state.actions).toContain('keys:#email:Enter,Tab')
    expect(state.actions).toContain('click:#submit')
    expect(state.actions).toContain('press:Sign in')
    expect(state.actions).toContain('clickLink:Forgot password?')
    expect(state.actions).toContain('screenshot:/tmp/login.png')

    await browser.close()
    expect(state.closed).toBe(true)
  })

  it('supports all page, URL, query string, title, visibility, and form assertions', async () => {
    const { driver } = createMockDriver({
      url: 'http://localhost:3000/users/42/profile?tab=settings&view=full',
      title: 'Ada Profile - Stacks',
      bodyText: 'Profile page for Ada Lovelace',
      elements: new Map([
        ['.banner', { text: 'Account Verified', visible: true, value: '', checked: false, files: [] }],
        ['.hidden-modal', { text: 'Secret', visible: false, value: '', checked: false, files: [] }],
        ['#bio', { text: '', visible: true, value: 'Mathematician', checked: false, files: [] }],
        ['#tos', { text: '', visible: true, value: '1', checked: true, files: [] }],
      ]),
    })

    const browser = new Browser(driver)

    await browser.assertSee('Ada Lovelace')
    await browser.assertDontSee('Forbidden')
    await browser.assertSeeIn('.banner', 'Verified')
    await browser.assertPathIs('/users/42/profile')
    await browser.assertPathIs('/users/*/profile')
    await browser.assertPathBeginsWith('/users/42')
    await browser.assertQueryStringHas('tab')
    await browser.assertQueryStringHas('tab', 'settings')
    await browser.assertQueryStringMissing('debug')
    await browser.assertTitle('Ada Profile - Stacks')
    await browser.assertTitleContains('Profile')
    await browser.assertVisible('.banner')
    await browser.assertMissing('.hidden-modal')
    await browser.assertMissing('.does-not-exist')
    await browser.assertInputValue('#bio', 'Mathematician')
    await browser.assertChecked('#tos')

    // Failure assertions
    await expect(browser.assertSee('Ghost')).rejects.toThrow(/Did not see expected text/)
    await expect(browser.assertDontSee('Ada')).rejects.toThrow(/Saw unexpected text/)
    await expect(browser.assertSeeIn('.banner', 'Nope')).rejects.toThrow(/Did not see expected text/)
    await expect(browser.assertSeeIn('.missing', 'x')).rejects.toThrow(/was not found/)
    await expect(browser.assertPathIs('/admin')).rejects.toThrow(/Expected current path/)
    await expect(browser.assertPathBeginsWith('/admin')).rejects.toThrow(/to begin with/)
    await expect(browser.assertQueryStringHas('missing')).rejects.toThrow(/to contain key/)
    await expect(browser.assertQueryStringHas('tab', 'wrong')).rejects.toThrow(/to equal/)
    await expect(browser.assertQueryStringMissing('tab')).rejects.toThrow(/not to contain key/)
    await expect(browser.assertTitle('Other')).rejects.toThrow(/Expected page title/)
    await expect(browser.assertTitleContains('Other')).rejects.toThrow(/to contain/)
    await expect(browser.assertVisible('.hidden-modal')).rejects.toThrow(/to be visible/)
    await expect(browser.assertMissing('.banner')).rejects.toThrow(/to be missing/)
    await expect(browser.assertInputValue('#bio', 'Wrong')).rejects.toThrow(/to have value/)
    await expect(browser.assertNotChecked('#tos')).rejects.toThrow(/not to be checked/)
  })

  it('supports waitFor, waitForText, waitUntilMissing, and pause', async () => {
    const { driver, state } = createMockDriver({
      bodyText: 'Loading...',
      elements: new Map([
        ['.spinner', { text: 'Spinning', visible: true, value: '', checked: false, files: [] }],
        ['.ready', { text: 'Loaded!', visible: false, value: '', checked: false, files: [] }],
      ]),
    })

    const browser = new Browser(driver, { defaultTimeoutMs: 500, pollIntervalMs: 10 })

    setTimeout(() => {
      state.elements.get('.spinner')!.visible = false
      state.elements.get('.ready')!.visible = true
      state.bodyText = 'Dashboard Loaded!'
    }, 35)

    await browser.waitUntilMissing('.spinner', 500)
    await browser.waitFor('.ready', 500)
    await browser.waitForText('Dashboard Loaded!', 500)
    await browser.pause(5)

    await expect(browser.waitFor('.never-appears', 40)).rejects.toThrow(/Timed out/)
    await expect(browser.waitForText('Never Appears', 40)).rejects.toThrow(/Timed out/)
  })

  it('captures PNG screenshots and dispatches CDP commands through createCdpBrowserDriver', async () => {
    const sent: Array<{ method: string, params: Record<string, unknown> }> = []
    const listeners = new Map<string, Set<(event: any) => void>>()
    const fakePngBase64 = Buffer.from('fake-png-bytes').toString('base64')

    const fakeSocket = {
      extensions: '',
      addEventListener(type: string, fn: (event: any) => void) {
        let set = listeners.get(type)
        if (!set) listeners.set(type, set = new Set())
        set.add(fn)
      },
      send(raw: string) {
        const msg = JSON.parse(raw) as { id: number, method: string, params: Record<string, unknown> }
        sent.push({ method: msg.method, params: msg.params })

        let result: Record<string, unknown> = {}
        if (msg.method === 'Page.captureScreenshot')
          result = { data: fakePngBase64 }
        else if (msg.method === 'DOM.getDocument')
          result = { root: { nodeId: 1 } }
        else if (msg.method === 'DOM.querySelector')
          result = { nodeId: 7 }
        else if (msg.method === 'Runtime.evaluate')
          result = { result: { value: true } }

        queueMicrotask(() => {
          for (const fn of listeners.get('message') ?? [])
            fn({ data: JSON.stringify({ id: msg.id, result }) })
        })
      },
      close() {},
    } as unknown as WebSocket

    const cdp = new Cdp(fakeSocket)
    const browser = new Browser(createCdpBrowserDriver(cdp))

    await browser.screenshot(TEMP_SCREENSHOT)
    expect(existsSync(TEMP_SCREENSHOT)).toBe(true)
    expect(readFileSync(TEMP_SCREENSHOT, 'utf8')).toBe('fake-png-bytes')

    await browser.attach('input[type="file"]', '/tmp/doc.pdf')
    await browser.keys('#search', 'Enter')

    expect(sent.some(cmd => cmd.method === 'Page.captureScreenshot')).toBe(true)
    expect(sent.some(cmd => cmd.method === 'DOM.setFileInputFiles' && cmd.params.nodeId === 7)).toBe(true)
    expect(sent.some(cmd => cmd.method === 'Input.dispatchKeyEvent' && cmd.params.key === 'Enter')).toBe(true)

    cdp.disconnect()
  })
})

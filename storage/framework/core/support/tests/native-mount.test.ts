import { expect, test } from 'bun:test'
import { mountNativeSupport } from '../src/browser'
import type { BrowserBootOptions } from '../src/browser'

test('native layouts use their existing CSRF cookie without a token endpoint', async () => {
  const requests: string[] = []
  const boots: BrowserBootOptions[] = []
  const mount = mountNativeSupport({} as HTMLElement, {
    getCsrfToken: () => 'native-csrf-cookie',
    fetch: async (input, init) => {
      requests.push(input)
      if (input === '/api/support/config') return Response.json({ enabled: true, project: 'project', endpoint: 'https://hq.support', loaderUrl: 'https://hq.support/support.js', sessionEndpoint: '/api/support/session' })
      expect(input).toBe('/api/support/session')
      expect(init?.method).toBe('POST')
      expect(init?.credentials).toBe('same-origin')
      expect(new Headers(init?.headers).get('x-csrf-token')).toBe('native-csrf-cookie')
      return Response.json({ token: 'account-scoped-support-token' })
    },
    load: async () => ({ createSupport: () => ({ async boot(value) { boots.push(value) }, open() {}, close() {}, async update() {}, async track() {}, shutdown() {} }) }),
  })
  await mount.refresh()
  expect(requests).toEqual(['/api/support/config', '/api/support/session'])
  expect(boots[0]?.sessionToken).toBe('account-scoped-support-token')
  mount.shutdown()
})

test('native layout bridge authenticates server-side, clears identity before switches and ignores late results', async () => {
  const events = new EventTarget(), boots: BrowserBootOptions[] = []
  let shutdowns = 0, requests = 0, authenticated = true, release: (() => void) | undefined, wait = false
  const mount = mountNativeSupport({} as HTMLElement, {
    events, getToken: () => 'native-bearer',
    fetch: async (input, init) => {
      requests++
      expect(init?.credentials).toBe('same-origin')
      if (input.endsWith('/config')) return Response.json({ enabled: true, project: 'project', endpoint: 'https://hq.support', loaderUrl: 'https://hq.support/support.js', sessionEndpoint: '/api/support/session' })
      if (input.endsWith('/csrf-token')) return Response.json({ token: 'csrf' })
      expect(input).toBe('/api/support/session')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer native-bearer')
      expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf')
      expect(init?.body).toBeUndefined()
      if (wait) await new Promise<void>(resolve => { release = resolve })
      return authenticated ? Response.json({ token: 'scoped-customer-token' }) : Response.json({}, { status: 401 })
    },
    load: async () => ({ createSupport: () => ({ async boot(value) { boots.push(value) }, open() {}, close() {}, async update() {}, async track() {}, shutdown() { shutdowns++ } }) }),
  })
  await mount.refresh()
  expect(boots[0]?.sessionToken).toBe('scoped-customer-token')
  const requestsWhileActive = requests
  events.dispatchEvent(new Event('stx:navigate'))
  await Bun.sleep(1)
  expect(requests).toBe(requestsWhileActive)
  expect(shutdowns).toBe(0)
  authenticated = false
  events.dispatchEvent(new Event('stacks:auth-changing'))
  expect(shutdowns).toBe(1)
  await mount.refresh()
  expect(boots).toHaveLength(1)
  authenticated = true; wait = true
  const pending = mount.refresh()
  while (!release) await Bun.sleep(1)
  mount.shutdown(); release()
  await pending
  expect(boots).toHaveLength(1)
  const before = requests
  events.dispatchEvent(new Event('stx:navigate'))
  await Bun.sleep(1)
  expect(requests).toBe(before)
})

test('cached history restores recheck the current account after clearing the old widget', async () => {
  const events = new EventTarget()
  const boots: (string | undefined)[] = []
  let token: string | undefined = 'first-account'
  let sessionRequests = 0
  let visibleToken: string | undefined
  const mount = mountNativeSupport({} as HTMLElement, {
    events,
    getCsrfToken: () => 'csrf',
    fetch: async (input) => {
      if (input === '/api/support/config')
        return Response.json({ enabled: true, project: 'project', endpoint: 'https://hq.support', loaderUrl: 'https://hq.support/support.js', sessionEndpoint: '/api/support/session' })
      expect(input).toBe('/api/support/session')
      sessionRequests++
      return token ? Response.json({ token }) : Response.json({}, { status: 401 })
    },
    load: async () => ({
      createSupport: () => ({
        async boot(options) {
          visibleToken = options.sessionToken
          boots.push(visibleToken)
        },
        open() {},
        close() {},
        async update() {},
        async track() {},
        shutdown() { visibleToken = undefined },
      }),
    }),
  })
  const show = (persisted: boolean) => events.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }))

  try {
    await mount.refresh()
    show(false)
    await Bun.sleep(0)
    expect(sessionRequests).toBe(1)

    events.dispatchEvent(new Event('pagehide'))
    expect(visibleToken).toBeUndefined()
    token = 'second-account'
    show(true)
    await Bun.sleep(0)
    expect(sessionRequests).toBe(2)
    expect(visibleToken).toBe('second-account')

    events.dispatchEvent(new Event('pagehide'))
    token = undefined
    show(true)
    await Bun.sleep(0)
    expect(sessionRequests).toBe(3)
    expect(visibleToken).toBeUndefined()
    expect(boots).toEqual(['first-account', 'second-account'])
  }
  finally {
    mount.shutdown()
  }

  show(true)
  await Bun.sleep(0)
  expect(sessionRequests).toBe(3)
})

test('a disposed native refresh stops before reading credentials or issuing a customer session', async () => {
  const requests: string[] = []
  const mount = mountNativeSupport({} as HTMLElement, {
    events: new EventTarget(),
    getToken: () => { requests.push('token'); return 'token' },
    fetch: async (input) => {
      requests.push(input)
      if (input.endsWith('/config'))
        return Response.json({ enabled: true, project: 'p', endpoint: 'https://hq.support', loaderUrl: 'https://hq.support/loader.js', sessionEndpoint: '/api/support/session' })
      return Response.json({ token: 'fake' })
    },
  })
  const pending = mount.refresh()
  mount.shutdown()
  await pending
  expect(requests).toEqual(['/api/support/config'])
})

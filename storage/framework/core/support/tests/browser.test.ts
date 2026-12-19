import { expect, test } from 'bun:test'
import { createSupportBrowser } from '../src/browser'

test('boots a registered widget without DOM globals and clears identity before reboot', async () => {
  const calls: unknown[] = []
  const browser = createSupportBrowser({
    boot: async config => { calls.push(['boot', config]) },
    open: () => calls.push('open'), close: () => calls.push('close'),
    update: async config => { calls.push(['update', config]) },
    track: async input => { calls.push(['track', input]) },
    shutdown: () => calls.push('shutdown'),
  })
  await browser.boot({ project: 'p', sessionToken: 'customer-a' })
  browser.open()
  await browser.track('order.viewed', { id: 'order-1' })
  await browser.boot({ project: 'p', sessionToken: 'customer-b' })
  expect(calls).toEqual([
    ['boot', { url: 'https://hq.support', project: 'p', token: 'customer-a', locale: undefined }],
    'open', ['track', { event: 'order.viewed', attributes: { id: 'order-1' } }], 'shutdown',
    ['boot', { url: 'https://hq.support', project: 'p', token: 'customer-b', locale: undefined }],
  ])
  browser.shutdown()
  browser.shutdown()
  expect(calls.filter(call => call === 'shutdown')).toHaveLength(2)
  expect(() => browser.open()).toThrow('not booted')
})

test('does not reopen a widget whose pending boot was shut down', async () => {
  let finish: () => void = () => {}
  let shutdowns = 0
  const browser = createSupportBrowser({ boot: () => new Promise<void>(resolve => { finish = resolve }), open() {}, close() {}, update() {}, track: async () => {}, shutdown() { shutdowns++ } })
  const pending = browser.boot({ project: 'p' })
  browser.shutdown()
  finish()
  await pending
  expect(shutdowns).toBeGreaterThanOrEqual(1)
  expect(() => browser.open()).toThrow('not booted')
})

test('a stale boot settling after shutdown and reboot does not shut down the newer boot', async () => {
  const resolvers: Array<() => void> = []
  let shutdowns = 0
  const browser = createSupportBrowser({
    boot: () => new Promise<void>(resolve => { resolvers.push(resolve) }),
    open() {},
    close() {},
    update() {},
    track: async () => {},
    shutdown() { shutdowns++ },
  })
  const first = browser.boot({ project: 'p', sessionToken: 'first' })
  browser.shutdown()
  expect(shutdowns).toBe(1)
  const second = browser.boot({ project: 'p', sessionToken: 'second' })
  resolvers[0]!()
  await first
  expect(shutdowns).toBe(1)
  await expect(browser.boot({ project: 'p', sessionToken: 'third' })).rejects.toThrow('already booting')
  resolvers[1]!()
  await second
  expect(shutdowns).toBe(1)
  expect(() => browser.open()).not.toThrow()
})

test('a widget teardown failure leaves the previous customer inaccessible and permits recovery', async () => {
  let attempts = 0
  const browser = createSupportBrowser({
    async boot() {}, open() {}, close() {}, update() {}, async track() {},
    shutdown() {
      if (++attempts === 1) throw new Error('teardown failed')
    },
  })
  await browser.boot({ project: 'first' })
  await expect(browser.boot({ project: 'second' })).rejects.toThrow('teardown failed')
  expect(() => browser.open()).toThrow('not booted')
  expect(attempts).toBe(1)
  await browser.boot({ project: 'second' })
  expect(attempts).toBe(2)
  expect(() => browser.open()).not.toThrow()
  browser.shutdown()
})

test.each(['partial', 'stale'])('retries failed cleanup after a %s boot before switching customers', async (kind) => {
  const gate = Promise.withResolvers<void>()
  const calls: string[] = []
  let fail = false
  const browser = createSupportBrowser({
    async boot({ project }) {
      calls.push(project)
      if (project === 'first') await gate.promise
    },
    open() {}, close() {}, update() {}, async track() {},
    shutdown() {
      calls.push('shutdown')
      if (fail) throw new Error('cleanup failed')
    },
  })
  const pending = browser.boot({ project: 'first' })
  if (kind === 'stale') browser.shutdown()
  fail = true
  if (kind === 'stale') gate.resolve()
  else gate.reject(new Error('boot failed'))
  await expect(pending).rejects.toThrow('cleanup failed')
  fail = false
  await browser.boot({ project: 'second' })
  expect(calls.slice(-3)).toEqual(['shutdown', 'shutdown', 'second'])
  expect(calls).toHaveLength(kind === 'stale' ? 5 : 4)
})

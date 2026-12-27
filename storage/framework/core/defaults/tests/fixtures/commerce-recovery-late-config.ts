import { expect, test } from 'bun:test'
import process from 'node:process'

process.env.APP_ENV = 'test'

// Stand in for the config loader, so the test decides when the app's config is there.
const scope = globalThis as Record<symbol, unknown>
let finishLoading!: (config: unknown) => void
scope[Symbol.for('@stacksjs/config:overridesReady')] = new Promise((resolve) => { finishLoading = resolve })

const { config } = await import('@stacksjs/config')
const { default: refunds } = await import('../../../../defaults/app/Jobs/Commerce/RetryUnconfirmedRefundsJob')
const { default: carts } = await import('../../../../defaults/app/Jobs/Commerce/CleanupAbandonedCartsJob')
const settings = config as unknown as { commerce: unknown, payment: unknown }

test('the jobs wait for the config of the app rather than act on the defaults', async () => {
  settings.payment = { driver: 'adyen', adyen: { apiKey: '', merchantAccount: '' } }
  const finished: string[] = []
  const cleaned = carts.handle!().finally(() => finished.push('carts'))
  const retried = refunds.handle!().finally(() => finished.push('refunds'))
  await Bun.sleep(100)
  expect(finished).toEqual([])

  settings.commerce = { enabled: true, cartRetentionDays: false }
  finishLoading(config)
  expect(await cleaned).toEqual({ deleted: 0, skipped: true })
  expect(await retried).toMatchObject({ settled: [], skipped: true })
})

test('no cart is deleted when config/commerce.ts failed to load', async () => {
  settings.commerce = { enabled: true, cartRetentionDays: 90 }
  scope[Symbol.for('@stacksjs/config:source')] = { from: 'files', loaded: [], failed: [{ name: 'commerce', error: 'Unexpected end of file' }] }
  await expect(carts.handle!()).rejects.toThrow('config/commerce.ts did not load, so how long to keep carts is unknown: Unexpected end of file')
})

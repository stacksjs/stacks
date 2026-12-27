import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

// An app without commerce: a database none of its tables were migrated into.
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = join(tmpdir(), `stacks-no-commerce-${process.pid}.sqlite`)
process.env.APP_ENV = 'test'

const { config } = await import('@stacksjs/config')
const { ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH, prefix: '' } } } })

const { registerPaymentDriver } = await import('@stacksjs/payments')
const { default: refunds } = await import('../../../../defaults/app/Jobs/Commerce/RetryUnconfirmedRefundsJob')
const { default: upsells } = await import('../../../../defaults/app/Jobs/Commerce/ReleaseStaleUpsellsJob')
const { default: carts } = await import('../../../../defaults/app/Jobs/Commerce/CleanupAbandonedCartsJob')

test('each job does nothing without the commerce tables, and says nothing', async () => {
  const printed: unknown[] = []
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream)
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      printed.push(String(chunk))
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest)
    }) as typeof stream.write
  }
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    // eslint-disable-next-line no-console
    console[method] = (...args: unknown[]) => { printed.push(args) }
  }

  const settings = config as unknown as { payment: unknown }
  // Without a payment provider, then with one, so the tables are what stops it.
  settings.payment = { driver: 'adyen', adyen: { apiKey: '', merchantAccount: '' } }
  expect(await refunds.handle!()).toMatchObject({ settled: [], skipped: true })
  registerPaymentDriver('untouched', () => { throw new Error('the provider was asked for') })
  settings.payment = { driver: 'untouched' }
  expect(await refunds.handle!()).toMatchObject({ settled: [], skipped: true })
  expect(await upsells.handle!()).toEqual({ released: 0, skipped: true })
  expect(await carts.handle!()).toEqual({ deleted: 0, skipped: true })
  await Bun.sleep(50)
  expect(printed).toEqual([])
})

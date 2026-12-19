import type { RequestInstance } from '@stacksjs/types'
import { assertIsolatedOk, runIsolated, withDisposableDatabase } from '@stacksjs/testing'
import { expect, mock, test } from 'bun:test'

function request(fields: Record<string, unknown>) {
  return {
    getParam: () => '1',
    get: (key: string) => fields[key],
    all: () => fields,
    user: () => ({ id: 10 }),
    validate: async () => {},
  } as unknown as RequestInstance
}

// Keep simulated writes and delivery events out of other suites.
if (!process.env.STACKS_SHIPPING_FIXTURE) {
  test('shipping action validation', async () => {
    await withDisposableDatabase('sqlite', async (database) => {
      const result = await runIsolated(import.meta.path, {
        env: { ...database.env, STACKS_TEST_DATABASE: 'configured', STACKS_SHIPPING_FIXTURE: '1' },
        envFile: false,
      })
      assertIsolatedOk(result)
    })
  }, 30000)
}
else {
  const { db } = await import('@stacksjs/database/runtime')
  const { tryStartRoute } = await import('../../storage/framework/core/commerce/src/shippings/tracking')
  const write = mock(async (data: unknown) => ({ data }))
  const update = mock(async (id: number, data: unknown) => ({ id, data }))
  const catalog = { store: write, update }
  mock.module('@stacksjs/commerce', () => ({
    shippings: { methods: catalog, zones: catalog, rates: catalog, routes: catalog, tracking: { recordCourierPing: write, startStop: write, completeStop: write, failStop: write, tryStartRoute } },
  }))

  const actions = '../../storage/framework/defaults/app/Actions/Commerce/Shipping/'
  async function post(action: string, fields: Record<string, unknown>): Promise<Response> {
    const { default: handler } = await import(`${actions}${action}Action.ts`)
    return handler.handle(request(fields))
  }

  test('shipping method prices and free shipping thresholds are whole minor units', async () => {
    expect((await post('ShippingMethodStore', { baseRate: 1.25 })).status).toBe(422)
    expect((await post('ShippingMethodUpdate', { free_shipping: 5.99 })).status).toBe(422)
    expect((await post('ShippingMethodUpdate', { base_rate: null })).status).toBe(422)
    expect((await post('ShippingMethodStore', { base_rate: 0, freeShipping: null })).status).toBe(200)
  })

  await db.unsafe('CREATE TABLE couriers (id INTEGER PRIMARY KEY, user_id INTEGER)').execute()
  await db.unsafe('INSERT INTO couriers VALUES (1, 10)').execute()
  test('malformed coordinates and optional readings never become valid fixes', async () => {
    const fix = { latitude: '0', longitude: '-0.2' }
    write.mockClear()
    for (const patch of [{ latitude: true }, { longitude: ' ' }, { accuracy: 'unknown' }, { speed: [] }, { heading: '0x10' }])
      expect((await post('CourierPingStore', { ...fix, ...patch })).status).toBe(422)
    expect(write).not.toHaveBeenCalled()
    expect((await post('CourierPingStore', { ...fix, accuracy: '0' })).status).toBe(200)
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ latitude: 0, longitude: -0.2, accuracy: 0 }))
  })

  await db.unsafe('CREATE TABLE delivery_routes (id INTEGER PRIMARY KEY, courier_id INTEGER, status TEXT, started_at TEXT)').execute()
  await db.unsafe('CREATE TABLE delivery_stops (id INTEGER PRIMARY KEY, delivery_route_id INTEGER, status TEXT)').execute()
  await db.unsafe("INSERT INTO delivery_routes VALUES (1, 1, 'active', NULL)").execute()
  await db.unsafe("INSERT INTO delivery_stops VALUES (1, 1, 'completed')").execute()

  test('terminal stops cannot be started, completed or failed again', async () => {
    write.mockClear()
    for (const status of ['completed', 'failed', 'skipped']) {
      await db.unsafe('UPDATE delivery_stops SET status = ?', [status]).execute()
      for (const action of ['DeliveryStopComplete', 'DeliveryStopStart', 'DeliveryStopFail'])
        expect((await post(action, { reason: 'Unavailable' })).status).toBe(409)
    }
    expect(write).not.toHaveBeenCalled()
    await db.unsafe("UPDATE delivery_stops SET status = 'arrived'").execute()
    expect((await post('DeliveryStopStart', {})).status).toBe(409)
    expect((await post('DeliveryStopComplete', {})).status).toBe(200)
  })

  test('starting a route twice preserves its start time and closed routes stay closed', async () => {
    write.mockClear()
    for (const status of ['completed', 'cancelled', 'active']) {
      await db.unsafe('UPDATE delivery_routes SET status = ?', [status]).execute()
      expect((await post('DeliveryRouteStart', {})).status).toBe(status === 'active' ? 200 : 409)
    }
    expect(write).not.toHaveBeenCalled()
    await db.unsafe("UPDATE delivery_routes SET status = 'planned'").execute()
    expect((await post('DeliveryRouteStart', {})).status).toBe(200)
    const current = () => db.selectFrom('delivery_routes').select(['status', 'started_at']).executeTakeFirst()
    const started = await current()
    expect(started?.status).toBe('active')
    expect(started?.started_at).toBeTruthy()
    expect((await post('DeliveryRouteStart', {})).status).toBe(200)
    expect(await current()).toEqual(started)
  })

  test('rate writes reject contradictory weight bounds and malformed amounts', async () => {
    for (const fields of [{ weightFrom: 1, weight_from: 2 }, { weightTo: null }, { rate: false }, { weight_from: ' ' }])
      expect((await post('ShippingRateUpdate', fields)).status).toBe(422)
    expect((await post('ShippingRateUpdate', { weightFrom: '0.5', rate: 0 })).status).toBe(200)
  })

  test('shipping method and zone links reject malformed or contradictory IDs including legacy spellings', async () => {
    for (const action of ['ShippingRateStore', 'ShippingRateUpdate', 'ShippingZoneStore', 'ShippingZoneUpdate']) {
      for (const fields of [{ shippingMethodId: true }, { shippingmethod_id: '1e2' }, { shipping_method_id: 2, shippingmethod_id: 3 }])
        expect((await post(action, fields)).status).toBe(422)
    }
    expect((await post('ShippingRateUpdate', { shipping_zone_id: null })).status).toBe(422)
    expect((await post('ShippingRateUpdate', { shippingZoneId: 1, shippingzone_id: '2' })).status).toBe(422)
    expect((await post('ShippingRateUpdate', { shippingMethodId: 2, shippingmethod_id: '2' })).status).toBe(200)
  })

  test('delivery route metrics and courier assignment cannot change through coercion', async () => {
    for (const fields of [{ courierId: true }, { courier_id: 1, courierId: 2 }, { stops: [] }, { total_distance: null }, { deliveryTime: false }])
      expect((await post('DeliveryRouteUpdate', fields)).status).toBe(422)
    expect((await post('DeliveryRouteStore', { delivery_time: 1, deliveryTime: 2 })).status).toBe(422)
    expect((await post('DeliveryRouteUpdate', { stops: 0, totalDistance: '0' })).status).toBe(200)
  })

  test('buffered readings preserve the device timestamp and reject impossible dates', async () => {
    const fix = { latitude: '0', longitude: '0' }
    const when = '2024-02-29T12:30:00Z'
    write.mockClear()
    for (const recordedAt of ['12/31/2025', '2025-02-29T12:00:00Z', '2024-01-01'])
      expect((await post('CourierPingStore', { ...fix, recordedAt })).status).toBe(422)
    expect((await post('CourierPingStore', { ...fix, recorded_at: when, recordedAt: '2024-03-01T12:30:00Z' })).status).toBe(422)
    expect(write).not.toHaveBeenCalled()
    expect((await post('CourierPingStore', { ...fix, recorded_at: when })).status).toBe(200)
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ recordedAt: when }))
  })

  test('completion notes and failure reasons respect the stop notes column', async () => {
    await db.unsafe("UPDATE delivery_routes SET status = 'active'").execute()
    await db.unsafe("UPDATE delivery_stops SET status = 'arrived'").execute()
    write.mockClear()
    expect((await post('DeliveryStopComplete', { notes: {} })).status).toBe(422)
    expect((await post('DeliveryStopComplete', { notes: 'x'.repeat(1001) })).status).toBe(422)
    expect((await post('DeliveryStopFail', { reason: 'x'.repeat(1001) })).status).toBe(422)
    expect(write).not.toHaveBeenCalled()
    expect((await post('DeliveryStopFail', { reason: '  Unavailable  ' })).status).toBe(200)
    expect(write).toHaveBeenCalledWith(1, 'Unavailable')
  })
}

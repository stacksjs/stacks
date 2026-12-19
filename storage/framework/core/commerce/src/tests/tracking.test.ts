import { beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { db } from '@stacksjs/database'
import { events } from '@stacksjs/events'
import { log } from '@stacksjs/logging'
import { refreshDatabase } from './setup'
import { ARRIVAL_RADIUS_METERS, NEARBY_RADIUS_METERS, recordCourierPing } from '../shippings/tracking/ping'
import { assignStop, completeStop, failStop, startRoute, startStop } from '../shippings/tracking/stops'

declare module '@stacksjs/events' {
  interface AppEvents {
    'delivery:nearby': Record<string, unknown>
    'delivery:arrived': Record<string, unknown>
    'delivery:completed': Record<string, unknown>
    'delivery:failed': Record<string, unknown>
    'delivery:started': Record<string, unknown>
    'order:delivered': Record<string, unknown>
  }
}

// A dropoff in central London, and points at known distances from it.
const DROPOFF = { latitude: 51.5074, longitude: -0.1278 }

/**
 * A point `metres` due north of the dropoff. One degree of latitude is ~111.32km
 * anywhere, so north is the axis that needs no cosine correction.
 */
function northOf(metres: number): { latitude: number, longitude: number } {
  return { latitude: DROPOFF.latitude + metres / 111_320, longitude: DROPOFF.longitude }
}

async function makeCourier(): Promise<number> {
  await db.insertInto('couriers').values({
    uuid: crypto.randomUUID(),
    name: 'Test Courier',
    phone: '+15550000000',
    vehicle_number: 'VAN-1',
    license: 'L-1',
    status: 'active',
  }).executeTakeFirst()

  const row = await db.selectFrom('couriers').select(['id']).orderBy('id', 'desc').executeTakeFirst() as { id: number }
  return Number(row.id)
}

async function makeRoute(courierId: number): Promise<number> {
  await db.insertInto('delivery_routes').values({
    uuid: crypto.randomUUID(),
    courier_id: courierId,
    courier: 'Test Courier',
    vehicle: 'VAN-1',
    stops: 1,
    delivery_time: 30,
    total_distance: 5,
    last_active: 0,
    status: 'planned',
  }).executeTakeFirst()

  const row = await db.selectFrom('delivery_routes').select(['id']).orderBy('id', 'desc').executeTakeFirst() as { id: number }
  return Number(row.id)
}

async function makeOrder(status = 'PROCESSING'): Promise<number> {
  await db.insertInto('orders').values({
    uuid: crypto.randomUUID(),
    status,
    total_amount: 1000,
    order_type: 'DELIVERY',
    delivery_address: '1 Test Street',
  } as never).executeTakeFirst()

  const row = await db.selectFrom('orders').select(['id']).orderBy('id', 'desc').executeTakeFirst() as { id: number }
  return Number(row.id)
}

async function orderStatus(orderId: number): Promise<string> {
  const row = await db.selectFrom('orders').where('id', '=', orderId).select(['status']).executeTakeFirst() as { status: string }
  return row.status
}

async function stopRow(stopId: number): Promise<Record<string, unknown>> {
  return await db.selectFrom('delivery_stops').where('id', '=', stopId).selectAll().executeTakeFirst() as Record<string, unknown>
}

beforeEach(async () => {
  await refreshDatabase()
})

describe('Courier tracking', () => {
  describe('recordCourierPing', () => {
    it('rejects a ping from a courier that does not exist', async () => {
      await expect(recordCourierPing({ courierId: 999_999, ...DROPOFF })).rejects.toThrow(/Unknown courier/)
    })

    it('moves the courier to the reported position', async () => {
      const courierId = await makeCourier()

      await recordCourierPing({ courierId, ...DROPOFF })

      const courier = await db.selectFrom('couriers').where('id', '=', courierId)
        .select(['latitude', 'longitude']).executeTakeFirst() as { latitude: number, longitude: number }

      expect(Number(courier.latitude)).toBeCloseTo(DROPOFF.latitude, 4)
      expect(Number(courier.longitude)).toBeCloseTo(DROPOFF.longitude, 4)
    })

    it('stores an inaccurate fix but does not move the courier with it', async () => {
      const courierId = await makeCourier()
      await recordCourierPing({ courierId, ...DROPOFF })

      // 2km of reported error. Trusting it would drag the marker across the
      // city and could trip arrival from streets away.
      const result = await recordCourierPing({ courierId, ...northOf(5000), accuracy: 2000 })

      expect(result.pingId).not.toBeNull()

      const courier = await db.selectFrom('couriers').where('id', '=', courierId)
        .select(['latitude']).executeTakeFirst() as { latitude: number }
      expect(Number(courier.latitude)).toBeCloseTo(DROPOFF.latitude, 4)
    })

    it('crosses nearby once, then stops reporting it', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder()
      const stop = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })
      await startRoute(routeId)
      await startStop(Number(stop.id))

      const inside = northOf(NEARBY_RADIUS_METERS - 100)
      const first = await recordCourierPing({ courierId, ...inside })
      const second = await recordCourierPing({ courierId, ...inside })

      expect(first.crossedNearby).toBe(true)
      // Without the latch this fires again on every fix, which is a text
      // message every few seconds for the last stretch of the journey.
      expect(second.crossedNearby).toBe(false)
    })

    it('keeps a pending order deliverable if a ping reaches the door before the stop starts', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('PENDING')
      const stop = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })
      await startRoute(routeId)
      expect((await recordCourierPing({ courierId, ...DROPOFF })).crossedArrival).toBe(false)
      expect(await startStop(Number(stop.id))).toMatchObject({ status: 'en_route' })
      expect(await completeStop(Number(stop.id))).toMatchObject({ status: 'completed' })
      expect(await orderStatus(orderId)).toBe('DELIVERED')
    })

    it('crosses arrival once and latches arrived_at', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder()
      const stop = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })
      await startRoute(routeId)
      await startStop(Number(stop.id))

      const atDoor = northOf(ARRIVAL_RADIUS_METERS - 20)
      const first = await recordCourierPing({ courierId, ...atDoor, recordedAt: '2026-11-28T10:00:00.000Z' })
      const second = await recordCourierPing({ courierId, ...atDoor, recordedAt: '2026-11-28T10:00:05.000Z' })

      expect(first.crossedArrival).toBe(true)
      expect(second.crossedArrival).toBe(false)
      expect((await stopRow(Number(stop.id))).arrived_at).not.toBeNull()
    })

    it('preserves live position, ETA, and tracking events when backfilling an older fix (#3508)', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder()
      const stop = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })
      await startRoute(routeId)
      await startStop(Number(stop.id))

      const livePos = northOf(1500)
      const t2 = '2026-11-28T12:01:00.000Z'
      const t1 = '2026-11-28T12:00:00.000Z'

      // Ensure the active route started after T1 so backfill is not attached to a newer route
      await db.updateTable('delivery_routes').set({ started_at: '2026-11-28T12:00:30.000Z' }).where('id', '=', routeId).execute()

      const live = await recordCourierPing({ courierId, ...livePos, speed: 10, recordedAt: t2 })
      expect(live.etaSeconds).not.toBeNull()

      const stopAfterLive = await stopRow(Number(stop.id))
      const emitted: string[] = []
      const onNearby = () => { emitted.push('delivery:nearby') }
      const onArrived = () => { emitted.push('delivery:arrived') }
      events.on('delivery:nearby', onNearby)
      events.on('delivery:arrived', onArrived)

      try {
        // Older fix at T1 happens to be right at the door — must NOT overwrite live state or fire proximity events
        const backfillPos = northOf(ARRIVAL_RADIUS_METERS - 10)
        const backfill = await recordCourierPing({ courierId, ...backfillPos, speed: 10, recordedAt: t1 })
        const duplicate = await recordCourierPing({ courierId, ...backfillPos, speed: 10, recordedAt: '2026-11-28T12:00:00Z' })

        expect(backfill.pingId).not.toBeNull()
        expect(duplicate.pingId).toBe(backfill.pingId)
        expect(backfill.routeId).toBeNull()
        expect(backfill.etaSeconds).toBeNull()
        expect(backfill.crossedNearby).toBe(false)
        expect(backfill.crossedArrival).toBe(false)
        expect(emitted).toEqual([])

        const courier = await db.selectFrom('couriers').where('id', '=', courierId)
          .select(['latitude', 'longitude', 'last_ping_at']).executeTakeFirst() as { latitude: number, longitude: number, last_ping_at: string }
        expect(Number(courier.latitude)).toBeCloseTo(livePos.latitude, 4)
        expect(Number(courier.longitude)).toBeCloseTo(livePos.longitude, 4)
        expect(courier.last_ping_at).toBe(t2)

        const stopAfterBackfill = await stopRow(Number(stop.id))
        expect(stopAfterBackfill.eta_at).toBe(stopAfterLive.eta_at)
        expect(stopAfterBackfill.notified_nearby_at).toBeNull()
        expect(stopAfterBackfill.arrived_at).toBeNull()
        expect(stopAfterBackfill.status).toBe('en_route')

        const pings = await db.selectFrom('courier_pings').where('courier_id', '=', courierId).selectAll().execute()
        expect(pings).toHaveLength(2)
      }
      finally {
        events.off('delivery:nearby', onNearby)
        events.off('delivery:arrived', onArrived)
      }
    })

    it('deduplicates concurrent retries for the same courier and timestamp (#3508)', async () => {
      const courierId = await makeCourier()
      const t2 = '2026-11-28T14:01:00.000Z'
      const t1 = '2026-11-28T14:00:00.000Z'

      await recordCourierPing({ courierId, ...northOf(800), recordedAt: t2 })

      const results = await Promise.all([
        recordCourierPing({ courierId, ...northOf(1200), recordedAt: t1 }),
        recordCourierPing({ courierId, ...northOf(1200), recordedAt: t1 }),
        recordCourierPing({ courierId, ...northOf(1200), recordedAt: '2026-11-28T14:00:00Z' }),
      ])

      const ids = new Set(results.map(r => r.pingId))
      expect(ids.size).toBe(1)
      expect(results[0]!.pingId).not.toBeNull()

      const pings = await db.selectFrom('courier_pings').where('courier_id', '=', courierId).selectAll().execute()
      expect(pings).toHaveLength(2)

      const courier = await db.selectFrom('couriers').where('id', '=', courierId)
        .select(['last_ping_at']).executeTakeFirst() as { last_ping_at: string }
      expect(courier.last_ping_at).toBe(t2)
    })
  })

  describe('concurrent delivery updates', () => {
    it('closes a route when its last two stops finish together and ignores a late start', async () => {
      const routeId = await makeRoute(await makeCourier())
      const a = await assignStop({ deliveryRouteId: routeId, address: '1 Test Street' })
      const b = await assignStop({ deliveryRouteId: routeId, address: '2 Test Street' })
      const begin: (id: number) => Promise<void> = startRoute
      expect(await begin(routeId)).toBeUndefined()
      const results = await Promise.all([completeStop(Number(a.id)), failStop(Number(b.id), 'closed')])
      expect(results.filter(Boolean)).toHaveLength(2)
      const route = () => db.selectFrom('delivery_routes').where('id', '=', routeId).select(['status']).executeTakeFirst()
      expect((await route())?.status).toBe('completed')
      await startRoute(routeId)
      expect((await route())?.status).toBe('completed')
    })

    for (const table of ['delivery_stops', 'orders', 'delivery_routes', 'couriers']) {
      it(`rejects the handover if the database silently skips the ${table} status change`, async () => {
        const courierId = await makeCourier()
        const routeId = await makeRoute(courierId)
        const orderId = await makeOrder()
        const { id } = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street' })
        await startRoute(routeId)
        await startStop(Number(id))
        await db.updateTable('couriers').set({ status: 'on_delivery' }).where('id', '=', courierId).execute()
        await db.unsafe(`CREATE TRIGGER skip_status BEFORE UPDATE OF status ON ${table}
          BEGIN SELECT RAISE(IGNORE); END`).execute()
        const emitted: string[] = []
        const completed = () => { emitted.push('completed') }
        events.on('delivery:completed', completed)
        events.on('order:delivered', completed)
        try {
          await expect(completeStop(Number(id))).rejects.toThrow(/status/)
          expect(await stopRow(Number(id))).toMatchObject({ status: 'en_route', completed_at: null })
          expect(await orderStatus(orderId)).toBe('OUT_FOR_DELIVERY')
          const route = await db.selectFrom('delivery_routes').where('id', '=', routeId).select(['status']).executeTakeFirst()
          expect(route?.status).toBe('active')
          expect(emitted).toEqual([])
        }
        finally {
          events.off('delivery:completed', completed)
          events.off('order:delivered', completed)
          await db.unsafe('DROP TRIGGER skip_status').execute()
        }
      })
    }

    it('rolls back the handover and suppresses events when closing the route fails', async () => {
      const routeId = await makeRoute(await makeCourier())
      const orderId = await makeOrder('OUT_FOR_DELIVERY')
      const { id } = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street' })
      await startRoute(routeId)
      await db.unsafe(`CREATE TRIGGER reject_close BEFORE UPDATE ON delivery_routes
        BEGIN SELECT RAISE(ABORT, 'closing failed'); END`).execute()
      const emitted: string[] = []
      const completed = () => { emitted.push('completed') }
      events.on('delivery:completed', completed)
      events.on('order:delivered', completed)
      try {
        await expect(completeStop(Number(id))).rejects.toThrow(/closing failed/)
        expect((await stopRow(Number(id))).status).toBe('pending')
        expect(await orderStatus(orderId)).toBe('OUT_FOR_DELIVERY')
        expect(emitted).toEqual([])
      }
      finally {
        events.off('delivery:completed', completed)
        events.off('order:delivered', completed)
        await db.unsafe('DROP TRIGGER reject_close').execute()
      }
    })

    it('ignores an arrival ping when the stop closes during ingestion', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const { id } = await assignStop({ deliveryRouteId: routeId, address: '1 Test Street', ...DROPOFF })
      await startRoute(routeId)
      await startStop(Number(id))
      // Reproduce the other writer taking the stop between the fix and its threshold update.
      await db.unsafe(`CREATE TRIGGER close_during_ping AFTER INSERT ON courier_pings
        BEGIN UPDATE delivery_stops SET status = 'failed'; END`).execute()
      try {
        const result = await recordCourierPing({ courierId, ...DROPOFF })
        expect(result.crossedArrival).toBe(false)
        expect(await stopRow(Number(id))).toMatchObject({ status: 'failed', arrived_at: null, eta_at: null })
      }
      finally {
        await db.unsafe('DROP TRIGGER close_during_ping').execute()
      }
    })

    it('accepts only one handover result and publishes only the winning event', async () => {
      const routeId = await makeRoute(await makeCourier())
      const orderId = await makeOrder('OUT_FOR_DELIVERY')
      const { id } = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street' })
      await startRoute(routeId)
      await startStop(Number(id))
      const emitted: string[] = []
      const completed = () => { emitted.push('completed') }
      const failed = () => { emitted.push('failed') }
      events.on('delivery:completed', completed)
      events.on('delivery:failed', failed)
      try {
        const results = await Promise.all([completeStop(Number(id), 'signed'), failStop(Number(id), 'closed')])
        expect(results.filter(Boolean)).toHaveLength(1)
        const winner = results[0] ? 'completed' : 'failed'
        expect(await stopRow(Number(id))).toMatchObject({ status: winner, notes: results[0] ? 'signed' : 'closed' })
        expect(await orderStatus(orderId)).toBe(results[0] ? 'DELIVERED' : 'SHIPPED')
        expect(await startStop(Number(id))).toBeNull()
        expect(emitted).toEqual([winner])
      }
      finally {
        events.off('delivery:completed', completed)
        events.off('delivery:failed', failed)
      }
    })
  })

  describe('pickup and dropoff legs', () => {
    it('starting a pickup leaves the order where it is', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('PROCESSING')
      const pickup = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: 'The Restaurant',
        type: 'pickup',
        ...DROPOFF,
      })

      await startStop(Number(pickup.id))

      // Driving to the restaurant is not the customer's order being on its way.
      expect(await orderStatus(orderId)).toBe('PROCESSING')
    })

    it('completing a pickup puts the order out for delivery, not delivered', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('PROCESSING')
      const pickup = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: 'The Restaurant',
        type: 'pickup',
        ...DROPOFF,
      })

      await completeStop(Number(pickup.id))

      expect(await orderStatus(orderId)).toBe('OUT_FOR_DELIVERY')
    })

    it('completing the dropoff delivers the order', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('OUT_FOR_DELIVERY')
      const dropoff = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })

      await completeStop(Number(dropoff.id))

      expect(await orderStatus(orderId)).toBe('DELIVERED')
    })

    it('a failed pickup leaves the order with the merchant', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('PROCESSING')
      const pickup = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: 'The Restaurant',
        type: 'pickup',
        ...DROPOFF,
      })

      await failStop(Number(pickup.id), 'restaurant closed')

      // SHIPPED would claim it left a building it never left.
      expect(await orderStatus(orderId)).toBe('PROCESSING')
    })

    it('a failed dropoff sends the order back to the depot', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('OUT_FOR_DELIVERY')
      const dropoff = await assignStop({ deliveryRouteId: routeId, orderId, address: '1 Test Street', ...DROPOFF })

      await failStop(Number(dropoff.id), 'nobody home')

      expect(await orderStatus(orderId)).toBe('SHIPPED')
    })

    it('defaults a stop with no declared type to dropoff', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const stop = await assignStop({ deliveryRouteId: routeId, address: '1 Test Street', ...DROPOFF })

      expect((await stopRow(Number(stop.id))).type).toBe('dropoff')
    })

    it('starts a dropoff without warning when pickup already moved the order to OUT_FOR_DELIVERY (#3518)', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('PROCESSING')
      const pickup = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: 'The Restaurant',
        type: 'pickup',
        ...DROPOFF,
      })
      const dropoff = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: '1 Test Street',
        type: 'dropoff',
        ...DROPOFF,
      })

      const warnings: string[] = []
      const warnSpy = spyOn(log, 'warn').mockImplementation(async (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '))
      })
      const emitted: string[] = []
      const onCompleted = () => { emitted.push('delivery:completed') }
      const onStarted = () => { emitted.push('delivery:started') }
      events.on('delivery:completed', onCompleted)
      events.on('delivery:started', onStarted)

      try {
        await completeStop(Number(pickup.id))
        expect(await orderStatus(orderId)).toBe('OUT_FOR_DELIVERY')

        await startStop(Number(dropoff.id))
        expect(await orderStatus(orderId)).toBe('OUT_FOR_DELIVERY')
        expect(warnings.filter(w => w.includes('refused to move order'))).toEqual([])
        expect(emitted).toEqual(['delivery:completed', 'delivery:started'])

        await completeStop(Number(dropoff.id))
        expect(await orderStatus(orderId)).toBe('DELIVERED')
      }
      finally {
        warnSpy.mockRestore()
        events.off('delivery:completed', onCompleted)
        events.off('delivery:started', onStarted)
      }
    })

    it('still warns on genuine illegal order status transitions (#3518)', async () => {
      const courierId = await makeCourier()
      const routeId = await makeRoute(courierId)
      const orderId = await makeOrder('DELIVERED')
      const dropoff = await assignStop({
        deliveryRouteId: routeId,
        orderId,
        address: '1 Test Street',
        type: 'dropoff',
        ...DROPOFF,
      })

      const warnings: string[] = []
      const warnSpy = spyOn(log, 'warn').mockImplementation(async (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '))
      })

      try {
        await startStop(Number(dropoff.id))
        expect(await orderStatus(orderId)).toBe('DELIVERED')
        expect(warnings.some(w => w.includes('refused to move order') && w.includes('DELIVERED') && w.includes('OUT_FOR_DELIVERY'))).toBe(true)
      }
      finally {
        warnSpy.mockRestore()
      }
    })
  })
})

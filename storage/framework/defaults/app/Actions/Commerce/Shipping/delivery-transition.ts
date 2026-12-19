import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { commerceNotFound } from '../commerce-action'

export async function stopTransitionError(id: number, transition: 'start' | 'complete' | 'fail'): Promise<Response | undefined> {
  const stop = await db.selectFrom('delivery_stops')
    .innerJoin('delivery_routes', 'delivery_routes.id', '=', 'delivery_stops.delivery_route_id')
    .where('delivery_stops.id', '=', id)
    .select(['delivery_stops.status as status', 'delivery_routes.status as route_status'])
    .executeTakeFirst()
  if (!stop)
    return commerceNotFound('DeliveryStop', id)
  if (stop.route_status === 'completed' || stop.route_status === 'cancelled')
    return response.json({ message: 'This delivery route is closed.' }, 409)

  const allowed = transition === 'start' ? ['pending'] : ['pending', 'en_route', 'arrived']
  if (!allowed.includes(String(stop.status)))
    return response.json({ message: `Cannot ${transition} a ${stop.status} stop.` }, 409)
}

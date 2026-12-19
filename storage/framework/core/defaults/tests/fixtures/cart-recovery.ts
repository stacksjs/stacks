import type { RecoverableCartDispatchPayload } from '@stacksjs/commerce'
import { expect, test } from 'bun:test'
import { refreshDatabase } from '../../../commerce/src/tests/setup'
import { db } from '@stacksjs/database/runtime'
import { listen, off } from '@stacksjs/events'
import recover from '../../../../defaults/app/Jobs/Commerce/DispatchAbandonedCartRecoveryJob'

test('a listener failure belongs only to its cart', async () => {
  await refreshDatabase()
  for (const id of [1, 2]) {
    await db.insertInto('carts').values({
      id, session_token: `cart-${id}`, status: 'active', currency: 'USD', total_items: 1,
      subtotal: 100, total: 100, expires_at: '2099-01-01 00:00:00',
      updated_at: id === 1 ? '2025-03-02 10:00:00' : '2025-03-02 09:00:00',
    }).execute()
  }

  const topic = 'commerce:cart.abandoned' as never
  const delivered: number[] = []
  const receive = async ({ cart }: RecoverableCartDispatchPayload) => {
    if (cart.id === 1)
      throw new Error('delivery unavailable')
    delivered.push(cart.id)
  }
  listen(topic, receive)
  try {
    const result = await recover.handle!({ secret: 'fixture', now: new Date('2025-03-02T12:00:00.000Z') })
    expect(result).toMatchObject({
      scanned: 2, dispatched: 1, failed: 1,
      results: [
        { cartId: 1, ok: false, error: 'delivery unavailable' },
        { cartId: 2, ok: true },
      ],
    })
    expect(delivered).toEqual([2])
  }
  finally {
    off(topic, receive)
  }
})

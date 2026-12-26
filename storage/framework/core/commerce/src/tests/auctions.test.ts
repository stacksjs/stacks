import type { AuctionItemRow } from '../auctions/types'
import { beforeEach, describe, expect, it } from 'bun:test'
import { db } from '@stacksjs/database'
import { placeBid } from '../auctions/bids/place'
import { closeDueItems, closeItem } from '../auctions/lots/lifecycle'
import { refreshDatabase } from './setup'

/** Lots changing hands against real rows: buying one outright, and a bid that arrives as the lot is being closed. */

beforeEach(async () => {
  await refreshDatabase()
})

const CLOSES = '2026-11-16 20:00:00'
const at = (time: string) => new Date(`2026-11-16T${time}Z`)

async function insert(table: string, values: Record<string, unknown>): Promise<number> {
  await db.insertInto(table as any).values(values as any).execute()
  return Number((await db.selectFrom(table as any).select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst() as any).id)
}

async function seed(lot: Record<string, unknown> = {}) {
  const auction = await insert('auctions', { title: 'Gala', status: 'open', currency: 'USD', opens_at: '2026-11-01 00:00:00', closes_at: CLOSES })
  const item = await insert('auction_items', { auction_id: auction, lot_number: 1, title: 'Weekend away', starting_bid: 1000, status: 'open', extension_count: 0, ...lot })
  return { auction, item }
}
const lotOf = async (id: number) => await db.selectFrom('auction_items' as any).where('id', '=', id).selectAll().executeTakeFirst() as any as AuctionItemRow
const bids = async () => (await db.selectFrom('bids' as any).orderBy('id', 'asc').selectAll().execute() as any[]).map(bid => [bid.bidder_email, bid.status])
const bid = (itemId: number, name: string, amount: number, now: Date) => placeBid({ itemId, bidderName: name, bidderEmail: `${name}@example.com`, amount, now })

describe('auction lots', () => {
  it('decides every bid when a lot is bought outright', async () => {
    const s = await seed({ buy_now_price: 9000 })
    await bid(s.item, 'ada', 1000, at('12:00:00'))
    await bid(s.item, 'bo', 2000, at('12:01:00'))
    const bought = await bid(s.item, 'cy', 9000, at('12:02:00'))
    expect(bought).toMatchObject({ accepted: true, buyNow: true, bid: { status: 'won' } })
    expect((await lotOf(s.item)).status).toBe('sold')
    expect(await bids()).toEqual([['ada@example.com', 'lost'], ['bo@example.com', 'lost'], ['cy@example.com', 'won']])
  })

  it('does not close a lot that a late bid extended after the job read it', async () => {
    const s = await seed()
    const read = await lotOf(s.item)
    await db.updateTable('auction_items' as any).set({ closes_at: '2026-11-16 20:05:00' } as any).where('id', '=', s.item).execute()

    expect(await closeItem(read, at('20:00:30'), { onlyIfDue: true })).toBeNull()
    expect((await lotOf(s.item)).status).toBe('open')
    expect(await closeDueItems(s.auction, at('20:05:30'))).toHaveLength(1)
    expect((await lotOf(s.item)).status).toBe('passed')
  })

  it('still lets an organizer close a lot early', async () => {
    const s = await seed()
    await bid(s.item, 'ada', 1000, at('12:00:00'))
    expect(await closeItem(await lotOf(s.item), at('12:05:00'))).toMatchObject({ status: 'sold', winnerEmail: 'ada@example.com' })
  })
})
